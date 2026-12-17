# Plan 008: Consolidation's git calls get a long per-call limit, and a timed-out git is asked once

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report. Do not improvise. When done, update the status row for this plan
> in `plans/README.md`, unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**: `git diff --stat f3a2e77..HEAD -- src/hooks/lib/git-changes.ts src/daemon/consolidate.ts src/daemon/digest-job.ts tests/fixtures/git-changes-probe.ts tests/git-changes.test.ts tests/consolidation.test.ts`
> If any in-scope file changed since this plan was written, compare the
> "Current state" excerpts against the live code before you go on. On a
> mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: bug
- **Planned at**: commit `f3a2e77`, 2026-12-16

## Why this matters

Consolidation re-checks a cerebrum bullet when a file it cites changed since the bullet's commit. It learns this from `git diff --name-status -M <sha>` against the working tree, through `changesSince` in `src/hooks/lib/git-changes.ts`.

The budget consolidation uses, `UNCAPPED`, is documented as having "no deadline". In fact every git call is still cut at `GIT_CALL_MS = 500`. A timed-out answer is also not remembered, so the same diff is retried for every citation.

In a repository where that diff takes over half a second, this causes three problems:

1. Every citation check returns `null`, so no bullet is ever marked modified or moved, and the re-check never fires.
2. Each digest job spends about 0.5 s per cited file for nothing.
3. Consolidation runs this whole check after every digest, even when its 2-hour window has not elapsed and the check's result is thrown away.

After this plan:
- Consolidation's git calls may run up to 30 s each.
- The first git failure that is not git's own exit status (a timeout, a missing binary, output over the buffer) ends the git use for that budget.
- Consolidation checks its window before it asks git anything.

## Current state

Files:
- `src/hooks/lib/git-changes.ts` holds the `GitBudget` type, `hookBudget()`, `UNCAPPED`, the per-budget memo, `changesSince` and `commitAtOrBefore`. It lives under `src/hooks/`, so it may import only `node:` modules and files under `src/hooks/`, and it must never throw.
- `src/daemon/consolidate.ts` → `consolidate()` builds one budget per run and decides "not-due".
- `src/daemon/digest-job.ts` passes `UNCAPPED` directly, not a copy, at two sites.
- `src/hooks/lib/activity.ts` → `runGit`, which is read-only for this plan. It returns `{ error: "exit <n>" }` when git exited non-zero. It returns `{ error: <errno code> }` (for example `ETIMEDOUT`, `ENOENT`, `ENOBUFS`) when the process could not finish.
- `tests/fixtures/git-changes-probe.ts` is a child-process probe that prints `changesSince` / `commitAtOrBefore` answers as JSON.
- `tests/git-changes.test.ts` drives that probe, including with a fake slow `git` on `PATH`.

`src/hooks/lib/git-changes.ts:7-14`:

```ts
/** The one slice of wall time and the number of distinct commits a run may ask git about. */
export type GitBudget = { deadlineMs: number; commitsLeft: number };

export type Change = { kind: "modified" } | { kind: "moved"; to: string };

const HOOK_GIT_BUDGET_MS = 300;
const HOOK_GIT_COMMITS = 8;
const GIT_CALL_MS = 500;
```

`src/hooks/lib/git-changes.ts:35-57`:

```ts
export function hookBudget(): GitBudget {
  return { deadlineMs: Date.now() + HOOK_GIT_BUDGET_MS, commitsLeft: HOOK_GIT_COMMITS };
}

/** Consolidation's budget: no deadline and no commit cap. Its memo lives as long as the process. */
export const UNCAPPED: GitBudget = {
  deadlineMs: Number.POSITIVE_INFINITY,
  commitsLeft: Number.POSITIVE_INFINITY,
};

// One memo per budget object, so an out-of-budget answer never reaches a fresh budget. Only
// answers git gave are kept.
const memos = new WeakMap<GitBudget, Map<string, unknown>>();

function memoOf(budget: GitBudget): Map<string, unknown> {
  let memo = memos.get(budget);
  if (!memo) memos.set(budget, (memo = new Map()));
  return memo;
}

function callMs(budget: GitBudget): number {
  return Math.min(GIT_CALL_MS, budget.deadlineMs - Date.now());
}
```

`src/hooks/lib/git-changes.ts:83-107`, `changesSince`. A timeout at line 103 returns `null` with nothing memoized:

```ts
export function changesSince(
  root: string,
  sha: string,
  budget: GitBudget,
): Map<string, Change> | "unknown" | null {
  if (!isCommit(sha)) return null;
  const memo = memoOf(budget);
  const key = `${root}\0${sha}`;
  if (memo.has(key)) return memo.get(key) as Map<string, Change> | "unknown";
  if (budget.commitsLeft <= 0 || callMs(budget) <= 0) return null;
  budget.commitsLeft -= 1;
  const known = runGit(root, ["cat-file", "-e", `${sha}^{commit}`], callMs(budget));
  if ("error" in known) {
    if (!known.error.startsWith("exit ")) return null;
    memo.set(key, "unknown");
    return "unknown";
  }
  const ms = callMs(budget);
  if (ms <= 0) return null;
  const diff = runGit(root, ["diff", "--name-status", "-z", "-M", "--relative", sha], ms);
  if ("error" in diff) return null;
  const changes = parseNameStatus(diff.stdout);
  memo.set(key, changes);
  return changes;
}
```

`src/hooks/lib/git-changes.ts:119-129`, inside `commitAtOrBefore`:

```ts
  const limit = callMs(budget);
  if (limit <= 0) return null;
  const run = runGit(
    root,
    ["rev-list", "-1", "--first-parent", `--before=${before}`, "HEAD"],
    limit,
  );
  if ("error" in run) {
    if (run.error.startsWith("exit ")) memo.set(key, null);
    return null;
  }
```

`src/daemon/consolidate.ts:172-183`. The citation check (`dueBullets`, line 181) runs before the window check (line 183):

```ts
  const head = headCommit(root);
  // One budget per call: its memo of git answers must not outlive the run.
  const budget = { ...UNCAPPED };
  const check = citationCheck({ root }, budget, { ignore: () => linkedProjects(memory) });
  // A run that predates the head column is placed by the commit at its start.
  const base =
    work.lastOkMs === null
      ? null
      : (work.lastOkHead ?? commitAtOrBefore(root, work.lastOkMs, budget));
  const due = dueBullets(bullets, base, work.lastOkMs === null, check);
  if (work.proposals.length === 0 && work.stale.length === 0 && due.size === 0) return "not-due";
  if (work.lastStartMs !== null && Date.now() - work.lastStartMs < opts.everyMs) return "not-due";
```

`src/daemon/digest-job.ts:10`, `:245` and `:486`, which use the shared const:

```ts
import { commitAtOrBefore, UNCAPPED } from "../hooks/lib/git-changes.ts";
```
```ts
  return commitAtOrBefore(entry.projectRoot, Date.parse(endedAt), UNCAPPED);
```
```ts
    const head = commitAtOrBefore(share.root, Date.parse(base.next.timestamp), UNCAPPED);
```

`tests/fixtures/git-changes-probe.ts:1-15`, the whole file:

```ts
import { commitAtOrBefore, changesSince, hookBudget } from "../../src/hooks/lib/git-changes.ts";

// Prints the git-changes helpers' answers as JSON, one shared hook budget for the whole run.
// argv: <project root> changes <sha>...   or   <project root> before <epoch ms>
const [root, mode, ...rest] = process.argv.slice(2) as [string, string, ...string[]];
const budget = hookBudget();
const started = Date.now();
const answers =
  mode === "before"
    ? [commitAtOrBefore(root, Number(rest[0]), budget)]
    : rest.map((sha) => {
        const r = changesSince(root, sha, budget);
        return r instanceof Map ? Object.fromEntries(r) : r;
      });
process.stdout.write(JSON.stringify({ answers, elapsedMs: Date.now() - started }));
```

`tests/git-changes.test.ts:76-94` is the slow-git pattern to copy. It puts a fake `git` first on `PATH` through the probe's env:

```ts
  test("a slow git leaves the run inside its shared budget and later commits unanswered", () => {
    const root = committedProject({ "a.ts": "a\n" });
    const first = git(root, "rev-parse", "HEAD").trim();
    fs.writeFileSync(path.join(root, "a.ts"), "a2\n");
    gitCommit(root, "second");
    const second = git(root, "rev-parse", "HEAD").trim();
    const bin = tempDir("crank-fake-git-");
    fs.writeFileSync(path.join(bin, "git"), "#!/bin/sh\nexec sleep 1\n", { mode: 0o755 });

    const started = Date.now();
    const slow = probe(root, ["changes", first, second], {
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    });
    expect(Date.now() - started).toBeLessThan(800);
    expect(slow.answers).toEqual([null, null]);
```

Note that `runGit` prepends `--no-optional-locks`, so a fake git sees `--no-optional-locks diff --name-status …` in `"$*"`.

Conventions:
- Comments keep only a current constraint. Exemplar: the `withLock` comments in `src/hooks/lib/lock.ts`.
- Every git call runs under a `GitBudget`.
- Hooks under `src/hooks/` exit 0 on every path, so nothing here may throw.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Git-changes tests | `bun test tests/git-changes.test.ts` | `0 fail` |
| Citation tests | `bun test tests/citations.test.ts` | `0 fail` |
| Consolidation tests | `bun test tests/consolidation.test.ts` | `0 fail` |
| Typecheck | `bun run typecheck` | exit 0 |
| Format | `bun run format` then `bun run format:check` | exit 0 |
| Lint | `bun run lint:health` | exit 0 (warnings are normal) |
| Full suite | `caffeinate -i bun run test` | exit 0; baseline at `f3a2e77`: 1,382 + 50 pass, 0 fail |

The full suite needs `crank-mem setup` to have run once on the machine. It has run here.

## Scope

**In scope** (the only files you should modify):
- `src/hooks/lib/git-changes.ts`
- `src/daemon/consolidate.ts`
- `src/daemon/digest-job.ts` (only the import and the two `UNCAPPED` call sites)
- `tests/fixtures/git-changes-probe.ts`
- `tests/git-changes.test.ts`
- `tests/consolidation.test.ts`

**Out of scope** (do NOT touch):
- The hook numbers `HOOK_GIT_BUDGET_MS` (300), `HOOK_GIT_COMMITS` (8) and the hooks' 500 ms per-call cap. Hooks run on every agent tool call under hard budgets (ADR 0019 and others).
- `src/hooks/lib/activity.ts` → `runGit`, and its `GIT_TIMEOUT_MS` and `GIT_MAX_BUFFER`.
- `src/hooks/lib/citations.ts`. It already takes a budget, and the fix lives in the budget.
- `src/hooks/post-read.ts` and `src/hooks/lib/injection.ts`. They keep `hookBudget()` and need no change.
- `CLAUDE.md`. Its sentence "consolidation leaves uncapped" stays true: there is still no deadline and no commit cap.

## Git workflow

- Branch: `advisor/008-consolidation-git-budget`
- Conventional Commits that explain why. Example:
  `fix(consolidation): let consolidation's git calls outlast the hook cap`
- Do NOT push or open a PR unless the operator told you to.

## Steps

### Step 1: Let the probe take a budget from its environment, and add two failing tests

In `tests/fixtures/git-changes-probe.ts`, replace the line `const budget = hookBudget();` with a budget picked from the environment. A plain object stays assignable before Step 2 adds the field.

```ts
// PROBE_CALL_MS: a budget with no deadline or commit cap and that per-call limit; else one hook budget.
const callMs = Number(process.env.PROBE_CALL_MS);
const budget = Number.isFinite(callMs)
  ? { deadlineMs: Number.POSITIVE_INFINITY, commitsLeft: Number.POSITIVE_INFINITY, perCallMs: callMs }
  : hookBudget();
```

Update the file's comment on line 3 to say "one shared budget for the whole run (a hook budget unless PROBE_CALL_MS is set)".

In `tests/git-changes.test.ts`, inside `describe("git changes", …)` after the slow-git test, add two tests. Build the fake git as a wrapper that logs every call and execs the real git. Resolve the real git's path *before* you change `PATH`:

```ts
/** A git on PATH that logs each call's arguments, sleeps `diffSleep` seconds on a diff, then runs the real git. */
function loggingGit(diffSleep: number): { bin: string; PATH: string; calls(): string[] } {
  const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf-8" }).stdout.trim();
  const bin = tempDir("crank-log-git-");
  const log = path.join(bin, "calls");
  fs.writeFileSync(
    path.join(bin, "git"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\ncase "$*" in *" diff "*) sleep ${diffSleep};; esac\nexec '${real}' "$@"\n`,
    { mode: 0o755 },
  );
  return {
    bin,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf-8").split("\n").filter(Boolean) : []),
  };
}
```

Put `loggingGit` at module level, next to `probe`. Then add:

1. `test("a budget with a long per-call limit waits for a diff slower than a hook's", …)`
   - Make a `committedProject({ "a.ts": "a\n" })` and take `first`.
   - Write `a.ts` again with `"a2\n"`.
   - With `const g = loggingGit(1)`, call `probe(root, ["changes", first], { PATH: g.PATH, PROBE_CALL_MS: "30000" })`.
   - Expect `answers` to equal `[{ "a.ts": { kind: "modified" } }]`.
   - Set the test timeout to `30_000` like its neighbours.
2. `test("the first git call that cannot finish ends the budget's git use", …)`
   - Make a project with two commits, `first` and `second`, as the slow-git test does.
   - With `const g = loggingGit(2)`, call `probe(root, ["changes", first, second, first], { PATH: g.PATH, PROBE_CALL_MS: "300" })`.
   - Expect `answers` to equal `[null, null, null]`.
   - Expect `g.calls().filter((c) => c.includes(" diff ")).length` to be `1`.
   - Timeout `30_000`.

**Verify**: `bun test tests/git-changes.test.ts` → the old tests pass, and both new tests fail:
- Test 1 fails because the 500 ms cap returns `null`.
- Test 2 fails because the log shows 2 or 3 diff calls.

If test 2 already passes, STOP.

### Step 2: Put the per-call limit in the budget and spend the budget on a failed call

In `src/hooks/lib/git-changes.ts`:

1. Change the type, and its doc, to:
   ```ts
   /** The one slice of wall time, the number of distinct commits a run may ask git about, and how long one git call may take. */
   export type GitBudget = { deadlineMs: number; commitsLeft: number; perCallMs: number };
   ```
2. Keep `GIT_CALL_MS = 500`, but use it only in `hookBudget()`. Return `{ deadlineMs: Date.now() + HOOK_GIT_BUDGET_MS, commitsLeft: HOOK_GIT_COMMITS, perCallMs: GIT_CALL_MS }`.
3. Replace the exported const `UNCAPPED` with a function, so no caller can share one budget object across runs:
   ```ts
   // A diff of a large working tree can take seconds; 30 s still ends a git that hangs.
   const UNCAPPED_CALL_MS = 30_000;

   /** A fresh budget with no deadline and no commit cap, for the daemon's jobs. */
   export function uncappedBudget(): GitBudget {
     return {
       deadlineMs: Number.POSITIVE_INFINITY,
       commitsLeft: Number.POSITIVE_INFINITY,
       perCallMs: UNCAPPED_CALL_MS,
     };
   }
   ```
   Why 30 s: the same job already waits up to `RUN_TIMEOUT_MS` (300 s, `src/daemon/gateway.ts:57`) on `claude -p`. A working-tree diff of tens of thousands of files takes a few seconds cold. With the new rule below, a hung git costs at most 30 s once per budget.
4. Change `callMs` to `return Math.min(budget.perCallMs, budget.deadlineMs - Date.now());`.
5. Add one helper, and call it wherever a `runGit` result has an `error` that does not start with `"exit "`:
   ```ts
   /** A git call that could not finish (timeout, no binary, output over the buffer) ends the budget's git use. */
   function spend(budget: GitBudget): null {
     budget.deadlineMs = Number.NEGATIVE_INFINITY;
     return null;
   }
   ```
   The call sites are:
   - In `changesSince`, `if (!known.error.startsWith("exit ")) return null;` becomes `if (!known.error.startsWith("exit ")) return spend(budget);`.
   - `if ("error" in diff) return null;` becomes `if ("error" in diff) return diff.error.startsWith("exit ") ? null : spend(budget);`.
   - In `commitAtOrBefore`, the `if ("error" in run)` block keeps its memo of `exit` failures and calls `spend(budget)` for the rest.
6. Update the memo comment (lines 45-46) to: "One memo per budget object, so an out-of-budget answer never reaches a fresh budget. Only answers git gave are kept; a call that could not finish spends the budget instead."

**Verify**: `bun run typecheck` → it fails only at the remaining `UNCAPPED` imports, in `src/daemon/consolidate.ts` and `src/daemon/digest-job.ts`. If any other file fails, STOP. Step 3 fixes these.

### Step 3: Move the callers to `uncappedBudget()` and check the window first

In `src/daemon/digest-job.ts`:
- Change the import on line 10 to `import { commitAtOrBefore, uncappedBudget } from "../hooks/lib/git-changes.ts";`.
- Replace `UNCAPPED` with `uncappedBudget()` at lines 245 and 486.

In `src/daemon/consolidate.ts`:
- Change the import on line 8 to bring in `uncappedBudget` instead of `UNCAPPED`.
- Reorder the body of `consolidate()` from line 172 so the cheap window check comes first. Its outcome is unchanged, because both checks return `"not-due"`:
  ```ts
  const head = headCommit(root);
  if (work.lastStartMs !== null && Date.now() - work.lastStartMs < opts.everyMs) return "not-due";
  // One budget per call: its memo of git answers must not outlive the run.
  const budget = uncappedBudget();
  const check = citationCheck({ root }, budget, { ignore: () => linkedProjects(memory) });
  // A run that predates the head column is placed by the commit at its start.
  const base =
    work.lastOkMs === null
      ? null
      : (work.lastOkHead ?? commitAtOrBefore(root, work.lastOkMs, budget));
  const due = dueBullets(bullets, base, work.lastOkMs === null, check);
  if (work.proposals.length === 0 && work.stale.length === 0 && due.size === 0) return "not-due";
  ```

**Verify**:
- `bun run typecheck` → exit 0.
- `grep -rnw UNCAPPED src tests scripts` → no output. `-w` matches whole words, so `UNCAPPED_CALL_MS` does not count.
- `bun test tests/git-changes.test.ts` → `0 fail`, both new tests included.

### Step 4: Pin that a job inside the window asks git for no diff

In `tests/consolidation.test.ts`, inside `describe("consolidation stamps and reads commits", …)`, add a test modelled on "a rechecked bullet the model leaves alone gets the run's commit, and a rename of its citation makes it due again" (around line 498). Use the same helpers: `dueProject()`, `journey`, `okStreamOf`, `digestOf`, `EMPTY`, `appendRecords`, `laterRecords`, `stop`, `rerun`, `gitCommit`.

1. `const j = journey(root, [{ lines: okStreamOf(digestOf([])) }, { lines: okStreamOf(EMPTY) }, { lines: okStreamOf(digestOf([])) }], { transcript, env: { TZ: "UTC" } });`
   Expect `j.job.status` to be `0` and `j.fake.calls().length` to be `2`. That is the digest plus one consolidation.
2. Change `src/a.ts` again (`fs.writeFileSync(path.join(root, "src/a.ts"), "export const a = 3;\n")`) and commit it with `gitCommit(root, "change a again")`, so the bullet would be due.
3. Build a logging git. Copy `loggingGit(0)` from Step 1 into this file as a local helper; do not import across test files.
4. `appendRecords(j.transcript, laterRecords("s2").records); stop(j);`
5. Then `const r = rerun(j, 10_000, { TZ: "UTC", PATH: \`${g.bin}${path.delimiter}${j.fake.env.PATH}\` });`. The fake `claude`'s directory stays on `PATH` behind the logging git. Pass no `--consolidate-every-ms` flag, so the default 2-hour window applies.
6. Expect:
   - `r.status` to be `0`
   - `j.fake.calls().length` to be `3` (the digest only, no consolidation)
   - `g.calls().filter((c) => c.includes(" diff "))` to equal `[]`

**Verify**: `bun test tests/consolidation.test.ts -t "stamps and reads commits"` → all pass. Then check that the new test catches the bug: temporarily revert only the reorder from Step 3 (`git stash` is NOT allowed; edit the two lines back by hand) and confirm the new test fails on the `diff` assertion. Then restore the reorder and confirm it passes again.

### Step 5: Run every gate

**Verify**, in order:
1. `bun run format` and then `bun run format:check` → exit 0.
2. `bun run typecheck` → exit 0.
3. `bun run lint:health` → exit 0.
4. `caffeinate -i bun run test` → exit 0 in both lanes.

## Test plan

- `tests/git-changes.test.ts`:
  - New: a budget with a long per-call limit answers a diff that takes 1 s. This is the bug: today it returns `null`.
  - New: the first call that cannot finish ends git use for the budget. Three asks produce one diff.
  - Existing tests must still pass unchanged: "a slow git leaves the run inside its shared budget…" (hook budget) and "at most eight distinct commits…".
- `tests/consolidation.test.ts`:
  - New: a job inside the 2-hour window runs no `git diff`.
  - Existing recheck tests ("before any ok run…", "a rechecked bullet…", "a store with no head on its ok run…") prove the due logic is unchanged.
- `tests/citations.test.ts` uses `hookBudget()` and must pass unchanged.

## Done criteria

- [ ] `grep -rnw UNCAPPED src tests scripts` prints nothing.
- [ ] `grep -n 'perCallMs' src/hooks/lib/git-changes.ts` shows the type field, `hookBudget`, `uncappedBudget` and `callMs`.
- [ ] `bun test tests/git-changes.test.ts tests/citations.test.ts tests/consolidation.test.ts` exits 0, including the 3 new tests.
- [ ] `bun run typecheck`, `bun run format:check` and `bun run lint:health` each exit 0.
- [ ] `caffeinate -i bun run test` exits 0.
- [ ] `git status --short` lists only the six in-scope files and `plans/README.md`.
- [ ] The `plans/README.md` status row for 008 is updated.

## STOP conditions

Stop and report back. Do not improvise if:
- `grep -rnw UNCAPPED src scripts tests` at the start shows a use other than its definition in `src/hooks/lib/git-changes.ts` and the callers in `src/daemon/consolidate.ts` and `src/daemon/digest-job.ts`. Another caller may rely on the shared object.
- Any test that existed before fails after Step 2 or Step 3, especially the hook-budget slow-git test (it must still finish under 800 ms).
- New test 2 passes before Step 2. That would mean the bug is not where this plan says it is.
- Step 4's harness cannot put the logging git ahead of the fake `claude` on `PATH` (the job fails to find `claude`, or fake calls are 0). Report this rather than restructuring the journey helpers.
- The fix seems to need a change to `src/hooks/lib/activity.ts` or `src/hooks/lib/citations.ts`.

## Maintenance notes

- **Adding a git helper.** Any new helper in `git-changes.ts` must use `callMs(budget)` for its timeout and `spend(budget)` for a failure that is not an exit status. Otherwise it reopens this bug.
- **A new long-running caller.** One that needs git without a deadline must call `uncappedBudget()` for a fresh object per run, and never keep one in a module-level const.
- **Worst cases.** A consolidation run can now spend up to 30 s on one hung git call before it gives up on git for the rest of that run. A hook still spends at most its 300 ms deadline.
- **Review focus.** Check the reorder in `consolidate()`: nothing between the old and the new position of the window check may have a side effect that a later step needs. At plan time, `headCommit` stays before it because `head` is used later. Also check that `spend` is called only for non-`exit` errors, because an `exit` failure is git's real answer ("no such commit") and stays memoized.
- **Overlap with plan 017.** Plan 017 (shared SQLite open helper) does not touch these files.
