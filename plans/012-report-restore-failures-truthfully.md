# Plan 012: `restore-memory` reports a write failure at once, with its cause and the saved copy

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report. Do not improvise. When done, update the status row for this plan
> in `plans/README.md`, unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**: `git diff --stat f3a2e77..HEAD -- src/hooks/lib/memory.ts src/hooks/lib/store-upkeep.ts src/cli/restore-memory.ts tests/snapshots.test.ts`
> If any in-scope file changed since this plan was written, compare the
> "Current state" excerpts against the live code before you go on. On a
> mismatch, treat it as a STOP condition.

## Status

- **Priority**: P3
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none. It overlaps with plans 010 and 017, which also edit `src/hooks/lib/memory.ts`; see Maintenance notes.
- **Category**: bug
- **Planned at**: commit `f3a2e77`, 2026-12-16

## Why this matters

`crank-mem restore-memory` (and `restore-memory --user` for `preferences.db`) does three things in order:
1. It saves the current store: as a daily snapshot, or, when the store is damaged, by moving it to `backups/memory/<stamp>.damaged`.
2. It copies the snapshot over the store with SQLite's backup API.
3. It retries the copy for 10 s.

Every copy error is treated as a lock, so a store the restore can never write fails slowly and misleadingly. Examples are a read-only file, a full disk, or a folder it cannot write. The user waits 10 s and then reads `memory.db stayed locked for 10 s`. If the store was damaged, it has already been moved aside, and nothing says where it went.

After this plan:
- An error a retry cannot fix is reported at once, with SQLite's own message.
- Every failure prints where the store was saved first.

## Current state

Files:
- `src/hooks/lib/memory.ts` → `restoreMemory` (lines 578-624, constants at 562-564) is the restore. It is the only caller of the retry loop.
- `src/hooks/lib/store-upkeep.ts` → `isDamaged` (lines 105-109) and `saveCurrentStore` (lines 111-135).
- `src/cli/restore-memory.ts` → `restoreFrom` (lines 38-68) prints the outcome. It is the only caller of `restoreMemory` (`grep -rn restoreMemory src scripts tests` shows only these two files).
- `tests/snapshots.test.ts` → `describe("restore-memory", …)` (starts at line 376) holds the black-box CLI tests.

`src/hooks/lib/memory.ts:562-564` and `:578-624`:

```ts
/** A restore retries a locked store every RESTORE_RETRY_MS for RESTORE_WAIT_MS. */
const RESTORE_WAIT_MS = 10_000;
const RESTORE_RETRY_MS = 100;
```

```ts
/**
 * Copies `snapshotFile` over `storeFile`, first saving the current store as a daily snapshot; the snapshot's
 * `user_version` must be 1 to `maxVersion`. savedAs: where the previous store went, null when there was none.
 */
export async function restoreMemory(
  storeFile: string,
  snapshotFile: string,
  maxVersion: number,
): Promise<
  { status: "restored"; savedAs: string | null } | { status: "invalid" | "busy"; detail: string }
> {
  const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite | undefined;
  if (!mod) throw new Error("node:sqlite is unavailable");
  let src: sqlite.DatabaseSync;
  try {
    const opened = openForRead(mod, snapshotFile);
    if (opened === null) return { status: "invalid", detail: "unable to open database file" };
    src = opened;
  } catch (err) {
    return { status: "invalid", detail: errorMessage(err) };
  }
  try {
    const problem = snapshotProblem(src, maxVersion);
    if (problem !== null) return { status: "invalid", detail: problem };
    const savedAs = saveCurrentStore(mod, storeFile);
    const firstMs = Date.now();
    for (;;) {
      try {
        await mod.backup(src, storeFile);
        break;
      } catch {
        if (Date.now() - firstMs >= RESTORE_WAIT_MS)
          return { status: "busy", detail: `${path.basename(storeFile)} stayed locked for 10 s` };
        await new Promise((resolve) => setTimeout(resolve, RESTORE_RETRY_MS));
      }
    }
    const db = new mod.DatabaseSync(storeFile);
    try {
      db.exec("PRAGMA journal_mode=WAL");
    } finally {
      db.close();
    }
    return { status: "restored", savedAs };
  } finally {
    src.close();
  }
}
```

`src/hooks/lib/store-upkeep.ts:105-109`, the existing damage classifier to build on:

```ts
/** SQLITE_NOTADB (26) or SQLITE_CORRUPT (11), extended codes included: the store is damaged, not busy or unwritable. */
export function isDamaged(err: unknown): boolean {
  const code = (err as { errcode?: unknown } | null)?.errcode;
  return typeof code === "number" && [26, 11].includes(code & 0xff);
}
```

`src/cli/restore-memory.ts:57-67`:

```ts
  if (result.status !== "restored") {
    console.error(
      result.status === "invalid"
        ? `crank-mem: cannot restore from ${source}: ${result.detail}`
        : `crank-mem: cannot restore: ${result.detail}.`,
    );
    return false;
  }
  console.log(`restored ${path.basename(storeFile)} from ${source}`);
  if (result.savedAs !== null) console.log(`  the previous store is at ${result.savedAs}`);
  return true;
```

**Do not retry only on `isBusy`.** That looks like the obvious fix, but it is wrong. `src/hooks/lib/code-db.ts:166-170` has `isBusy(err)` (SQLITE_BUSY, code 5). However, a probe run under bun 1.4.5 while planning showed that `node:sqlite`'s `backup()` reports the three failure kinds as follows:

| Situation | `errcode` | `message` |
|---|---|---|
| Destination held by another connection's exclusive transaction | `0` | `"not an error"` |
| Destination folder not writable | `14` | `"unable to open database file"` |
| Destination file mode 0444 | `8` | `"attempt to write a readonly database"` |

Under bun, a real lock therefore does *not* carry code 5. Retrying only `isBusy` errors would stop the retry on a real lock and break the existing test "a writer holding the store delays the restore by up to 10 seconds" (`tests/snapshots.test.ts:507`). So the rule must be the other way round: **stop at once on a code a retry cannot clear, and keep retrying everything else.**

`tests/snapshots.test.ts:507-525`, the existing lock test. Its exact stderr line must keep passing:

```ts
  test("a writer holding the store delays the restore by up to 10 seconds", async () => {
    const short = restoreProject();
    const calls = short.j.fake.calls().length;
    const brief = await holdStore(short.root, 500);
    const waited = runCli(short.root, ["restore-memory"]);
    expect(waited.status).toBe(0);
    await brief.exited;
    expect(search(short.root, "canary")).toBe("");
    expect(short.j.fake.calls().length).toBe(calls);

    const long = restoreProject();
    const held = await holdStore(long.root);
    const gaveUp = runCli(long.root, ["restore-memory"]);
    process.kill(-held.pid, "SIGKILL");
    await held.exited;
    expect(gaveUp.status).toBe(1);
    expect(gaveUp.stderr).toBe("crank-mem: cannot restore: memory.db stayed locked for 10 s.\n");
    expect(search(long.root, "canary")).toContain("Restore canary yankee");
  }, 40_000);
```

`restoreProject()` (`tests/snapshots.test.ts:380-394`) returns `{ root, real, s1, j }`:
- It runs one digest journey, which writes snapshot S1.
- It then seeds the observation "Restore canary yankee", which S1 does not hold.

`search(root, query)` comes from `tests/fake-claude.ts`. `memoryPath` comes from `src/hooks/lib/memory.ts`. `snapshots(root)` lists `.crank/backups/memory`.

CLAUDE.md test guidance that applies here:
- A `0o444` store opens as `"open"` and its first write throws "attempt to write a readonly database".
- SQLite creates `-wal` and `-shm` at the store's mode, so restore the mode of all three files afterwards, or the next open fails with `database is locked`.

Conventions:
- Comments keep only a current constraint. Exemplar: the `withLock` comments in `src/hooks/lib/lock.ts`.
- `src/hooks/lib/` imports only `node:` modules and files under `src/hooks/`.
- User-facing lines are plain and active.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Restore tests | `bun test tests/snapshots.test.ts -t "restore-memory"` | `0 fail` |
| Whole file | `bun test tests/snapshots.test.ts` | `0 fail` |
| Typecheck | `bun run typecheck` | exit 0 |
| Format | `bun run format` then `bun run format:check` | exit 0 |
| Lint | `bun run lint:health` | exit 0 (warnings are normal) |
| Full suite | `caffeinate -i bun run test` | exit 0; baseline at `f3a2e77`: 1,382 + 50 pass, 0 fail |

The full suite needs `crank-mem setup` to have run once on the machine. It has run here.

## Scope

**In scope** (the only files you should modify):
- `src/hooks/lib/memory.ts` (only `restoreMemory` and its two constants' comment)
- `src/hooks/lib/store-upkeep.ts` (add one exported classifier beside `isDamaged`)
- `src/cli/restore-memory.ts` (only `restoreFrom`)
- `tests/snapshots.test.ts`

**Out of scope** (do NOT touch):
- `src/hooks/lib/code-db.ts` → `isBusy`. Other callers depend on its exact meaning.
- `saveCurrentStore`'s behaviour (save or move aside). The fix only reports it better.
- The 10 s wait and the 100 ms retry interval.
- Node's behaviour when the destination is locked. `backup()` under node appeared to wait instead of throwing in the planning probe. That is pre-existing and not part of this plan.

## Git workflow

- Branch: `advisor/012-restore-failures`
- Conventional Commits. Example: `fix(restore): report a store the restore cannot write at once, with its cause`
- Do NOT push or open a PR unless the operator told you to.

## Steps

### Step 1: Add the failing test

In `tests/snapshots.test.ts`, inside `describe("restore-memory", …)`, after the test "a writer holding the store delays the restore by up to 10 seconds", add:

```ts
  test("a store the restore cannot write fails at once with SQLite's reason and names the saved copy", () => {
    const { root, real } = restoreProject();
    const store = memoryPath(root);
    const before = snapshots(root);
    fs.chmodSync(store, 0o444);
    const started = Date.now();
    let run: ReturnType<typeof runCli>;
    try {
      run = runCli(root, ["restore-memory"]);
    } finally {
      for (const f of [store, `${store}-wal`, `${store}-shm`])
        if (fs.existsSync(f)) fs.chmodSync(f, 0o644);
    }
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(run.status).toBe(1);
    expect(run.stderr).toBe("crank-mem: cannot restore: attempt to write a readonly database.\n");
    const saved = snapshots(root).filter((n) => !before.includes(n));
    expect(saved).toHaveLength(1);
    expect(run.stdout).toBe(
      `  the store was saved first at ${path.join(real, ".crank/backups/memory", saved[0]!)}\n`,
    );
    expect(search(root, "canary")).toContain("Restore canary yankee");
  }, 30_000);
```

Only the main file is made read-only. Its `-wal`/`-shm`, if present, stay writable, so saving the current store first still succeeds and the failure comes from the copy itself.

**Verify**: `bun test tests/snapshots.test.ts -t "cannot write fails at once"` → it FAILS. It runs for about 10 s, and the failure is on the elapsed-time assertion or on stderr, where the received value is `crank-mem: cannot restore: memory.db stayed locked for 10 s.`.
- If instead the received stderr mentions anything other than "stayed locked" (for example saving the snapshot failed first), STOP.

### Step 2: Add the classifier of errors a retry cannot clear

In `src/hooks/lib/store-upkeep.ts`, directly after `isDamaged`, add:

```ts
/**
 * An error no retry of a restore clears: SQLITE_READONLY (8), SQLITE_IOERR (10), SQLITE_FULL (13),
 * SQLITE_CANTOPEN (14), or a damaged file. A held lock does not reliably carry SQLITE_BUSY: bun 1.4's
 * backup() reports it as errcode 0.
 */
export function isLasting(err: unknown): boolean {
  const code = (err as { errcode?: unknown } | null)?.errcode;
  return isDamaged(err) || (typeof code === "number" && [8, 10, 13, 14].includes(code & 0xff));
}
```

**Verify**: `bun run typecheck` → exit 0.

### Step 3: Stop the retry on a lasting error, and carry `savedAs` on every failure

In `src/hooks/lib/memory.ts`:

1. Add `isLasting` to the existing import from `./store-upkeep.ts` (line 36). It becomes `import { isLasting, saveCurrentStore, snapshotBeforeMigration } from "./store-upkeep.ts";`.
2. Change `restoreMemory`'s return type to:
   ```ts
   Promise<
     | { status: "restored"; savedAs: string | null }
     | { status: "invalid"; detail: string }
     | { status: "busy" | "failed"; detail: string; savedAs: string | null }
   >
   ```
3. Replace the `catch { … }` of the retry loop with:
   ```ts
      } catch (err) {
        if (isLasting(err)) return { status: "failed", detail: errorMessage(err), savedAs };
        if (Date.now() - firstMs >= RESTORE_WAIT_MS)
          return {
            status: "busy",
            detail: `${path.basename(storeFile)} stayed locked for 10 s`,
            savedAs,
          };
        await new Promise((resolve) => setTimeout(resolve, RESTORE_RETRY_MS));
      }
   ```
4. Update the doc comment above `restoreMemory` to end: "savedAs: where the current store was saved or moved before the copy, null when there was none; a `busy` or `failed` result carries it too."
5. Update the comment on line 562 to: `/** A restore retries every RESTORE_RETRY_MS for RESTORE_WAIT_MS, unless the error is one no retry clears (isLasting). */`

**Verify**: `bun run typecheck` → exit 0. If `src/cli/restore-memory.ts` now fails to compile, continue to Step 4, which is expected to fix it. Any other file failing is a STOP.

### Step 4: Print the saved copy on failure

In `src/cli/restore-memory.ts` → `restoreFrom`, replace the `if (result.status !== "restored") { … }` block (lines 57-64) with:

```ts
  if (result.status !== "restored") {
    console.error(
      result.status === "invalid"
        ? `crank-mem: cannot restore from ${source}: ${result.detail}`
        : `crank-mem: cannot restore: ${result.detail}.`,
    );
    if (result.status !== "invalid" && result.savedAs !== null)
      console.log(`  the store was saved first at ${result.savedAs}`);
    return false;
  }
```

The saved-copy line goes to stdout, like the success path's "the previous store is at" line. That keeps the existing lock test's exact stderr assertion true.

**Verify**:
- `bun run typecheck` → exit 0.
- `bun test tests/snapshots.test.ts -t "restore-memory"` → `0 fail`. Both the new test and "a writer holding the store delays the restore by up to 10 seconds" must pass.

### Step 5: Run every gate

**Verify**, in order:
1. `bun run format` and then `bun run format:check` → exit 0.
2. `bun run typecheck` → exit 0.
3. `bun run lint:health` → exit 0.
4. `caffeinate -i bun run test` → exit 0 in both lanes.

## Test plan

- New, in `tests/snapshots.test.ts` → `describe("restore-memory")`: a read-only store makes the restore exit 1 in under 5 s. Stderr carries SQLite's "attempt to write a readonly database", stdout names the new saved snapshot, and the store's rows are untouched.
- Existing tests that guard the unchanged behaviour:
  - "a writer holding the store delays the restore by up to 10 seconds" (the busy path and its exact message)
  - "a damaged store is moved aside, then restored over"
  - "a bad source, or a failed save of the current store, changes nothing"
- Pattern: model the new test on the neighbouring restore tests (`restoreProject()`, `runCli`, `search`, `snapshots`).

## Done criteria

- [ ] `grep -n 'export function isLasting' src/hooks/lib/store-upkeep.ts` prints one line.
- [ ] `grep -n 'status: "failed", detail: errorMessage(err), savedAs' src/hooks/lib/memory.ts` prints one line.
- [ ] `bun test tests/snapshots.test.ts` exits 0, including the new test.
- [ ] `bun run typecheck`, `bun run format:check` and `bun run lint:health` each exit 0.
- [ ] `caffeinate -i bun run test` exits 0.
- [ ] `git status --short` lists only the four in-scope files and `plans/README.md`.
- [ ] The `plans/README.md` status row for 012 is updated.

## STOP conditions

Stop and report back. Do not improvise if:
- In Step 1, the new test fails for a reason other than the 10 s "stayed locked" path. For example, stderr says the snapshot could not be written. The read-only setup then does not reach the copy, and the test needs a different fixture.
- After Step 3, the existing test "a writer holding the store delays the restore by up to 10 seconds" fails. That means a real lock is surfacing with one of the codes in `isLasting` under this runtime. Report the `errcode` you see; do not drop the code from the list blindly.
- `grep -rn restoreMemory src scripts tests` shows a caller other than `src/cli/restore-memory.ts`. Another caller would need the new result shape too.
- The fix seems to need a change to `saveCurrentStore` or `isBusy`.

## Maintenance notes

- **Overlap with plans 010 and 017.** Plan 010 (owner-only permissions) and plan 017 (shared SQLite open helper) also edit `src/hooks/lib/memory.ts`. Land them one at a time and rebase. Plan 017 may move `restoreMemory`'s opens into a shared helper; it must keep `isLasting` as the retry rule.
- **Runtime changes.** If a later bun reports a held lock as `SQLITE_BUSY`, nothing breaks. Code 5 is not in `isLasting`, so it still retries.
- **Adding a code.** Only add a code to `isLasting` with a test that produces it. A code wrongly listed turns a short lock into an immediate failure.
- **Review focus.** Check that `savedAs` is captured before the loop (it is, from `saveCurrentStore`), and that the stdout line appears only for `busy` and `failed`, never for `invalid`. An invalid source returns before anything is saved.
