# Plan 017: Give the three migrated stores one shared open-and-version ladder

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**: `git diff --stat f3a2e77..HEAD -- src/hooks/lib/store-open.ts src/hooks/lib/memory.ts src/hooks/lib/memory-schema.ts src/hooks/lib/preferences-store.ts src/daemon/text-store.ts src/hooks/lib/code-db.ts src/hooks/lib/injection.ts tests/store-open.test.ts CLAUDE.md`
> Plans 010 and 012 land before this one and are **expected** to have changed
> `memory.ts`, `text-store.ts` and `preferences-store.ts`: 010 changes how the
> directories and files are created (permission modes), and 012 changes
> `restoreMemory`. Read their diffs (`git log -p f3a2e77..HEAD -- <file>`).
> Any **other** difference from the excerpts below is a STOP condition.

## Status

- **Priority**: P3
- **Effort**: M
- **Risk**: MED-HIGH. Every store open in the product passes through this code, including hooks that must never fail.
- **Depends on**: `plans/010-*.md` (owner-only permissions), `plans/012-*.md` (restore-memory error reporting), `plans/016-resolve-graph-seeds-in-sql.md` (also edits `code-db.ts`). All three must be DONE first.
- **Category**: tech-debt
- **Planned at**: commit `f3a2e77`, 2026-12-16

## Why this matters

crank-mem keeps three SQLite stores with schema migrations:
- `memory.db`, one per project
- `preferences.db`, one per user
- `sessions.db`, the session text, one per project

Each store's module repeats the same ladder by hand:
1. load `node:sqlite`
2. open the file (read-write with `query_only` for a read, because of a bun 1.4 bug)
3. read `PRAGMA user_version`
4. map the version to `missing` / `older` / `newer`
5. set WAL on a fresh file
6. migrate
7. map a failure to a status

The copies have already drifted. Project memory #776 records that `readCoverage` read every non-current version as `newer`, which paused the session-text back-fill. Memory #805 records the fix, which merged only the two `sessions.db` readers. The next store, or the next schema step, would copy the ladder again.

This plan moves the ladder into one module, `src/hooks/lib/store-open.ts`, and makes the three stores wrap it. The status each store reports in every case does not change.

## Current state

There are 8 separate `process.getBuiltinModule("node:sqlite")` calls today:
- `src/daemon/text-store.ts:153,331`
- `src/hooks/lib/code-db.ts:200`
- `src/hooks/lib/preferences-store.ts:69`
- `src/hooks/lib/memory.ts:348,482,505,589`

**The read open shared today**, `src/hooks/lib/memory.ts:299-313`. `preferences-store.ts` and `text-store.ts` import it from `memory.ts`:

```ts
/**
 * Opens a store to read, or returns null when the file is missing (node:sqlite creates a missing file on open).
 * Read-write: under bun a read-only open of a closed WAL store with no -shm fails.
 */
export function openForRead(mod: typeof sqlite, file: string): sqlite.DatabaseSync | null {
  if (!fs.existsSync(file)) return null;
  const db = new mod.DatabaseSync(file, { timeout: 200 });
  try {
    db.exec("PRAGMA query_only=ON");
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}
```

Why it opens read-write: `CLAUDE.md` says "Under bun 1.4, a `readOnly: true` open of a closed WAL store with no `-shm` throws `unable to open database file` (node opens it), so every read of a store or snapshot goes through `src/hooks/lib/memory.ts` (`readStore`, `readStoreSync`, `storeStatus`, `storeVersion`), whose private `openForRead` opens read-write with `query_only` and returns null for a missing file; `tests/helpers.ts` → `plantMemory("newer")` plants a WAL store so `tests/self-update.test.ts` and `tests/snapshots.test.ts` catch a regression." **Never** switch any read to `readOnly: true`.

**`userVersion`**, `src/hooks/lib/memory-schema.ts:152-154`. It is imported by `memory.ts`, `preferences-store.ts` and `text-store.ts`:

```ts
export function userVersion(db: sqlite.DatabaseSync): number {
  return Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
}
```

`src/hooks/lib/code-db.ts:188-191` has a private duplicate:

```ts
function userVersion(db: sqlite.DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version: number };
  return row.user_version;
}
```

**`StoreRead`**, `src/hooks/lib/memory.ts:79-80`. It is imported by `injection.ts:11`, `preferences-store.ts:19` and `text-store.ts:10`:

```ts
/** A read's result: `fn`'s answer over an open store, or the `StoreStatus` it read as. */
export type StoreRead<T> = { status: "open"; value: T } | { status: Exclude<StoreStatus, "open"> };
```

**memory.db open**, `src/hooks/lib/memory.ts:343-371`. A read keeps the handle open for the `Memory` object; any failure, busy included, reads as `unreadable`:

```ts
export function openMemory(
  file: string,
  mode: "read" | "write",
  renames: RenameGroups = NO_RENAMES,
): MemoryRead | MemoryWrite {
  const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite | undefined;
  if (!mod) return { status: "unreadable" };
  const read = mode === "read";
  let db: sqlite.DatabaseSync | undefined;
  try {
    if (read) {
      const opened = openForRead(mod, file);
      if (opened === null) return { status: "missing" };
      db = opened;
    } else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      db = new mod.DatabaseSync(file, { timeout: 10000 });
    }
    const v = userVersion(db);
    if (v > SCHEMA_VERSION) {
      db.close();
      return { status: "newer" };
    }
    return read ? readerAt(db, file, v, renames) : writerAt(db, file, v, renames);
  } catch {
    db?.close();
    return { status: "unreadable" };
  }
}
```

`readerAt` (`memory.ts:374-385`) closes the handle and returns `missing` for version 0 or `older` below `SCHEMA_VERSION`. `writerAt` (`memory.ts:398-423`) does these steps: at version 0 it runs `PRAGMA journal_mode=WAL`; when 0 < v < `SCHEMA_VERSION` it takes the pre-migration snapshot first, and a failure there is `unmigrated`; then it runs `migrate`.

`storeVersion`, `src/hooks/lib/memory.ts:480-493`:

```ts
/** The store's `user_version`, newer or older than this code's; null when there is no store or it cannot be read. */
export function storeVersion(root: string): number | null {
  const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite | undefined;
  if (!mod) return null;
  let db: sqlite.DatabaseSync | null = null;
  try {
    db = openForRead(mod, memoryPath(root));
    return db === null ? null : userVersion(db);
  } catch {
    return null;
  } finally {
    db?.close();
  }
}
```

**preferences.db**: `preferencesVersion` (`src/hooks/lib/preferences-store.ts:35-48`) is the same shape as `storeVersion`. `readPreferencesSync`, `preferences-store.ts:76-106`:

```ts
export function readPreferencesSync<T>(
  fn: (p: PreferencesReader) => T,
  home?: string,
): StoreRead<T> {
  const mod = sqliteModule();
  if (!mod) return { status: "unreadable" };
  let db: sqlite.DatabaseSync | null = null;
  try {
    db = openForRead(mod, preferencesPath(home));
    if (db === null) return { status: "missing" };
    const v = userVersion(db);
    if (v !== PREFERENCES_SCHEMA_VERSION) {
      return { status: v === 0 ? "missing" : v > PREFERENCES_SCHEMA_VERSION ? "newer" : "older" };
    }
    const open = db;
    return {
      status: "open",
      value: fn({
        liveBullets: () => liveBullets(open),
        bulletsById: (ids) => bulletsById(open, ids),
        searchBullets: (query) => searchBullets(open, query),
      }),
    };
  } catch (err) {
    // An open that fails reads as unreadable; `fn` throwing anything but a SQLite error is a bug.
    if (db === null) return { status: "unreadable" };
    return unreadableOr(err);
  } finally {
    db?.close();
  }
}
```

`openPreferencesForWrite`, `preferences-store.ts:109-128` (its first lines):

```ts
export function openPreferencesForWrite(home?: string): PreferencesWrite {
  const mod = sqliteModule();
  if (!mod) return { status: "unreadable" };
  const file = preferencesPath(home);
  let db: sqlite.DatabaseSync | undefined;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    db = new mod.DatabaseSync(file, { timeout: 10000 });
    const v = userVersion(db);
    if (v > PREFERENCES_SCHEMA_VERSION) {
      db.close();
      return { status: "newer" };
    }
    if (v === 0) db.exec("PRAGMA journal_mode=WAL");
    const open = db;
    const migratedFrom = v === PREFERENCES_SCHEMA_VERSION ? null : migrate(open);
    if (migratedFrom === "newer") {
      open.close();
      return { status: "newer" };
    }
```

Its catch (`preferences-store.ts:142-145`) closes and returns `unreadable`.

**sessions.db**: `openTextForWrite`, `src/daemon/text-store.ts:152-170`. Unlike the others, it reports `busy` and `damaged` apart from `unreadable`:

```ts
export function openTextForWrite(root: string, busyMs = TEXT_BUSY_MS): TextWrite {
  const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite | undefined;
  if (!mod) return { status: "unreadable" };
  let db: sqlite.DatabaseSync | undefined;
  try {
    const dir = storeDir(root);
    fs.mkdirSync(dir, { recursive: true });
    db = new mod.DatabaseSync(sessionTextPath(root), { timeout: busyMs });
    const v = userVersion(db);
    if (v > SCHEMA_VERSION) {
      db.close();
      return { status: "newer" };
    }
    if (v === 0) db.exec("PRAGMA journal_mode=WAL");
    const open = db;
    if (v < SCHEMA_VERSION && migrate(open) === "newer") {
      open.close();
      return { status: "newer" };
    }
```

`text-store.ts:199-203`:

```ts
  } catch (err) {
    db?.close();
    return { status: failedOpen(err) };
  }
}
```

`readAt`, `text-store.ts:325-347`, the one ladder that #805 merged:

```ts
/** `fn`'s answer over the project's `sessions.db`: "missing" when the file is absent or holds no tables yet, "older" below `minVersion`. */
function readAt<T>(
  root: string,
  fn: (db: sqlite.DatabaseSync) => T,
  minVersion: number,
): StoreRead<T> {
  const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite | undefined;
  if (!mod) return { status: "unreadable" };
  let db: sqlite.DatabaseSync | null = null;
  try {
    db = openForRead(mod, sessionTextPath(root));
    if (db === null) return { status: "missing" };
    const v = userVersion(db);
    if (v === 0) return { status: "missing" };
    if (v < minVersion) return { status: "older" };
    if (v > SCHEMA_VERSION) return { status: "newer" };
    return { status: "open", value: fn(db) };
  } catch (err) {
    return db === null ? { status: "unreadable" } : unreadableOr(err);
  } finally {
    db?.close();
  }
}
```

**code.db** (`src/hooks/lib/code-db.ts:199-233`, `openCodeDb`) follows a different policy on purpose: "The store is derived data: a corrupt or other-version file is deleted and rebuilt, never migrated" (`code-db.ts:12-14`). It answers `rebuild` / `readonly` / `busy`. Its ladder stays as it is. It only switches to the shared `sqliteModule()` and `userVersion`.

Invariants this plan must keep (from `CLAUDE.md`):
- "`sessions.db` is written only through `src/daemon/text-store.ts`, and nothing under `src/hooks/` opens or names it." The new helper therefore takes a **file path** and never names a store file. `tests/hooks-imports.test.ts` enforces the import half.
- "a busy store is never read as damaged or deleted": `openTextForWrite` must still return `busy` for a lock past `busyMs`, through `failedOpen` (`text-store.ts:140-144`).
- Hooks under `src/hooks/` import only `node:` modules. `tests/hooks-imports.test.ts` scans source text by regex, so a string literal `"import"` followed by a quote fails it.
- Each store's busy wait is unchanged:
  - reads: 200 ms, in `openForRead`
  - memory.db and preferences.db writes: 10,000 ms
  - sessions.db writes: the `busyMs` argument (`TEXT_BUSY_MS`)

Status mapping per store. The helper must let each caller keep **exactly** its row:

| Case | memory read | memory write | prefs read | prefs write | text read (`readAt`) | text write |
|---|---|---|---|---|---|---|
| no `node:sqlite` | unreadable | unreadable | unreadable | unreadable | unreadable | unreadable |
| file absent | missing | (creates) | missing | (creates) | missing | (creates) |
| v = 0 | missing | WAL + migrate | missing | WAL + migrate | missing | WAL + migrate |
| 0 < v < current | older | snapshot + migrate | older | migrate | older (below `minVersion`) | migrate |
| v > current | newer | newer | newer | newer | newer | newer |
| open/version throws | unreadable | unreadable | unreadable | unreadable | unreadable | busy / damaged / unreadable (`failedOpen`) |
| `fn` throws a SQLite error | unreadable (`readStore`) | n/a | unreadable | n/a | unreadable | n/a |
| `fn` throws anything else | rethrown | n/a | rethrown | n/a | rethrown | n/a |

Conventions:
- Comments keep only a current constraint; exemplar: the `withLock` comments in `src/hooks/lib/lock.ts`.
- When a function calls a rule's owner, its doc comment names the owner and does not restate the rule.
- When a change moves a thing, every comment naming it is rewritten. Grep `src`, `tests`, `scripts` and `CLAUDE.md` for `openForRead`, `userVersion` and `StoreRead` after each move.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Typecheck | `bun run typecheck` | exit 0 |
| Format | `bun run format` then `bun run format:check` | exit 0 |
| Lint (knip + complexity) | `bun run lint:health` | exit 0; knip reports no unused export or file |
| Store tests | `bun test tests/store-open.test.ts tests/memory.test.ts tests/preferences.test.ts tests/text-store.test.ts tests/snapshots.test.ts tests/session-text.test.ts tests/passages.test.ts tests/hooks-imports.test.ts` | 0 fail |
| Full suite | `caffeinate -i bun run test` | 0 fail in both lanes (baseline at `f3a2e77`: 1,382 + 50 pass, about 2 min) |

Tests need `crank-mem setup` run once (it has been on the planning machine). `tests/tool-lock.test.ts` → "takers racing to steal a dead-pid lock never hold it together" sometimes fails under the parallel lane. If it is the only failure, rerun `bun test tests/tool-lock.test.ts` alone before treating it as a regression.

## Scope

**In scope** (the only files you should modify):
- `src/hooks/lib/store-open.ts` (create)
- `src/hooks/lib/memory.ts`
- `src/hooks/lib/memory-schema.ts`: remove `userVersion` and import it instead
- `src/hooks/lib/preferences-store.ts`
- `src/daemon/text-store.ts`
- `src/hooks/lib/code-db.ts`: only `userVersion` and the `getBuiltinModule` line
- `src/hooks/lib/injection.ts`: only its `StoreRead` import
- `tests/store-open.test.ts` (create)
- `CLAUDE.md`: only the sentence quoted above naming "`src/hooks/lib/memory.ts` … whose private `openForRead`", plus one short entry for `store-open.ts` in the "shared core is `src/hooks/lib/`" list

**Out of scope** (do NOT touch, even though they look related):
- `openCodeDb`'s ladder (`code-db.ts:199-233`): different policy (rebuild, never migrate). Merging it would change its statuses.
- `settleRefs` (`memory.ts:504`) and `restoreMemory` (`memory.ts:582`): they open files for one-off writes or backups, not through the ladder. They may switch their `getBuiltinModule` line to `sqliteModule()`, but nothing else changes.
- Each store's `migrate` function and schema steps (`memory-schema.ts`, `text-store.ts`, `preferences-store.ts`): the helper hands back the version and the caller migrates, because the three migrations differ (memory takes a pre-migration snapshot, text re-cuts passages).
- `scripts/recall-eval.ts` and `scripts/text-search-eval.ts`, which open SQLite directly for their own copies. Dev scripts, out of scope.
- Any status name, busy wait or error message.

## Git workflow

- Branch: `advisor/017-share-one-sqlite-store-opener`
- One commit per step below; the full suite must be green before each commit. Conventional Commits that explain why, as in `git log` (e.g. `refactor(text): share one sessions.db reader and correct outgrown docs`). Suggested:
  - `refactor(store): give the store opens one home for the version ladder`
  - `refactor(text): open sessions.db through the shared ladder`
  - `refactor(preferences): open preferences.db through the shared ladder`
  - `refactor(memory): open memory.db through the shared ladder`
- Do NOT push or open a PR.

## Steps

### Step 1: Create `src/hooks/lib/store-open.ts` and move the shared pieces into it

Create the module. Import only `node:fs`, `node:path`, `type * as sqlite from "node:sqlite"` and `type { StoreStatus } from "./wire.ts"`. Move these here **unchanged**, then update every importer:
- `openForRead`, from `memory.ts`. Keep its doc comment; it states the bun constraint.
- `unreadableOr`, from `memory.ts`
- `StoreRead<T>`, from `memory.ts`
- `userVersion`, from `memory-schema.ts`. Keep the `Number(...)` form.

Add `sqliteModule()`, now the single `process.getBuiltinModule("node:sqlite")` call. Move the body of `preferences-store.ts:68-70` here and delete that private copy.

Then add the ladder. The target shape:

```ts
/** The open handle and its `user_version`, or the status a store at that version reads as. */
export type VersionedOpen =
  | { status: "open"; db: sqlite.DatabaseSync; version: number }
  | { status: Exclude<StoreStatus, "open"> };

/**
 * `file` opened to read through `openForRead`: "missing" when absent or at version 0, "older" below
 * `minVersion` (default `current`), "newer" above `current`, "unreadable" when the open throws. Only
 * an "open" result leaves the handle open; the caller closes it.
 */
export function openVersioned(
  file: string,
  opts: { current: number; minVersion?: number },
): VersionedOpen { /* … */ }

/** `fn`'s answer over `file` opened by `openVersioned` and closed after; a SQLite error from `fn` reads as "unreadable" (`unreadableOr`). */
export function readVersioned<T>(
  file: string,
  opts: { current: number; minVersion?: number },
  fn: (db: sqlite.DatabaseSync) => T,
): StoreRead<T> { /* … */ }

/** `file`'s `user_version`; null when there is no file or it cannot be read. */
export function versionOf(file: string): number | null { /* … */ }

/**
 * `file` opened to write after creating its directory, waiting `busyMs` on a lock: "newer" above
 * `current` (closed); WAL set on a fresh file (version 0). The caller migrates, closes, and maps
 * "failed" to its own status.
 */
export function openVersionedForWrite(
  file: string,
  opts: { current: number; busyMs: number },
): { status: "open"; db: sqlite.DatabaseSync; version: number } | { status: "newer" } | { status: "failed"; error: unknown } { /* … */ }
```

Implementation rules:
- `openVersioned`:
  - Order: no module → `unreadable`; `openForRead` returns null → `missing`; version 0 → close, `missing`; `version > current` → close, `newer`; `version < (minVersion ?? current)` → close, `older`; else `open`.
  - Any throw (open or `userVersion`) → close if opened, `unreadable`.
  - Check `newer` before `older`. The old code's checks never overlap, so either order yields the same result, but write it this way.
- `readVersioned`: copy `text-store.ts` `readAt`'s body (above), with `openVersioned` doing the ladder. A throw from `fn` goes to `unreadableOr(err)`, and the handle is always closed in `finally`.
- `versionOf`: copy `storeVersion`'s body with `file` as the argument.
- `openVersionedForWrite`:
  - No module → `{ status: "failed", error: new Error("node:sqlite is unavailable") }`.
  - Then `fs.mkdirSync(path.dirname(file), { recursive: true })` (keep any mode/permission option plan 010 added to these mkdir calls, identically).
  - Then `new mod.DatabaseSync(file, { timeout: opts.busyMs })` and `userVersion`.
  - `> current` → close, `newer`; `=== 0` → `PRAGMA journal_mode=WAL`.
  - Return `open` with the version. Any throw → close if opened, `{ status: "failed", error }`.
  - If plan 010 added a chmod of the store file after the open, keep it in the same place, here.

This step does not yet change any store's behaviour: only the moves and the new functions. Do not commit yet: knip reports the new exports as unused until Step 2's tests use them.

**Verify**:
- `bun run typecheck` → exit 0
- `grep -rn 'getBuiltinModule("node:sqlite")' src | wc -l` → 8: the preferences copy moved into `store-open.ts`. Step 3 brings it to 6, Step 5 to 2 and Step 6 to 1.
- `grep -rn "function userVersion\|function openForRead\|function unreadableOr\|type StoreRead<" src` → each appears exactly once, in `src/hooks/lib/store-open.ts`
- `bun test tests/hooks-imports.test.ts tests/memory.test.ts tests/preferences.test.ts tests/text-store.test.ts` → 0 fail

### Step 2: Write `tests/store-open.test.ts`, the behaviour of the ladder

Before rewiring any store, pin the ladder so Steps 3–5 are checked against it. Model it on `tests/text-store.test.ts`, which:
- imports `cleanup` and `tempDir` from `./helpers.ts` and calls `afterEach(cleanup)`
- makes a root with `tempDir("crank-text-store-")`
- opens a second connection with a `holder` function (`process.getBuiltinModule("node:sqlite")` → `new mod.DatabaseSync(file)`)

Copy that pattern. Cases:

1. `openVersioned` on an absent file → `missing`, **and the file still does not exist afterwards**. `node:sqlite` would create it on a naive open.
2. A file at `user_version` 0 → `missing`.
3. `current` 3, file at 2 → `older`. With `minVersion: 1` → `open`, with `version` 2.
4. `current` 3, file at 4 → `newer`.
5. A file holding garbage bytes (`fs.writeFileSync(file, "not a database")`) → `unreadable`.
6. The bun WAL regression: create a WAL store (`PRAGMA journal_mode=WAL`, write a row, close, delete `-shm` if present), then `openVersioned` → `open`. A `readOnly: true` open would throw here under bun.
7. `readVersioned` where `fn` throws a node:sqlite error (run `db.prepare("SELECT * FROM no_such_table")`) → `unreadable`. Where `fn` throws `new Error("bug")` → it rethrows.
8. `openVersionedForWrite` on an absent file in an absent directory → `open`, version 0, `PRAGMA journal_mode` reads `wal`.
9. A new file whose creation another connection blocks. The holder opens the not-yet-existing file, which creates it empty, and runs `BEGIN IMMEDIATE`. Then `openVersionedForWrite(file, { current: 1, busyMs: 100 })` → `failed`, returned in under 2 s, and `failedOpen(result.error)` → `"busy"`. Import `failedOpen` from `../src/daemon/text-store.ts`. In a `finally`, the holder runs `ROLLBACK` and closes. This mirrors `tests/text-store.test.ts` → "a new store whose creation another connection blocks reads busy": the lock surfaces at the `PRAGMA journal_mode=WAL` of a version-0 file.
10. `openVersionedForWrite` on a file holding `"not a database"` → `failed`, and `failedOpen(result.error)` → `"damaged"`. The file bytes are unchanged afterwards.
11. `versionOf` on an absent file → `null`, and the file is still absent. On a file at `user_version` 3 → `3`.

**Verify**:
- `bun test tests/store-open.test.ts` → 11 or more tests pass, 0 fail
- `bun run lint:health` → exit 0. The tests now use every new export, so knip has nothing unused. Commit Steps 1 and 2 together.

### Step 3: Open `sessions.db` through the ladder

In `src/daemon/text-store.ts`:
- `readAt` becomes a one-line call: `readVersioned(sessionTextPath(root), { current: SCHEMA_VERSION, minVersion }, fn)`. Keep `readAt` itself, since `readCoverage` and `readText` call it, and keep its doc comment.
- `openTextForWrite`: replace the module load, mkdir, open, version, `newer` and WAL lines with `openVersionedForWrite(sessionTextPath(root), { current: SCHEMA_VERSION, busyMs })`.
  - Map `failed` to `{ status: failedOpen(result.error) }`.
  - Keep the rest exactly: `migrate` when `version < SCHEMA_VERSION`, the `cutIsCurrent`/`recut` transaction, the store object, and the outer `try/catch` that closes and returns `failedOpen(err)` for throws after the open.
- Update the imports: `openForRead`, `unreadableOr` and `StoreRead` now come from `../hooks/lib/store-open.ts`, and `userVersion` too if still used by `migrate`.

**Verify**:
- `bun test tests/text-store.test.ts tests/session-text.test.ts tests/passages.test.ts tests/store-open.test.ts` → 0 fail
- `grep -n "getBuiltinModule" src/daemon/text-store.ts` → no output

Then run the full suite and commit.

### Step 4: Open `preferences.db` through the ladder

In `src/hooks/lib/preferences-store.ts`:
- `preferencesVersion(home)` → `return versionOf(preferencesPath(home));`
- `readPreferencesSync` → `readVersioned(preferencesPath(home), { current: PREFERENCES_SCHEMA_VERSION }, (db) => fn({ liveBullets: () => liveBullets(db), bulletsById: (ids) => bulletsById(db, ids), searchBullets: (query) => searchBullets(db, query) }))`
- `openPreferencesForWrite`: use `openVersionedForWrite(file, { current: PREFERENCES_SCHEMA_VERSION, busyMs: 10000 })`.
  - Map `failed` → `{ status: "unreadable" }` and `newer` → `{ status: "newer" }`.
  - Keep `migratedFrom = version === PREFERENCES_SCHEMA_VERSION ? null : migrate(open)` and everything after it.
  - Keep a `try/catch` around the part after the open that closes and returns `unreadable`.

**Verify**:
- `bun test tests/preferences.test.ts tests/self-update.test.ts tests/consolidation.test.ts tests/store-open.test.ts` → 0 fail
- `grep -n "getBuiltinModule\|openForRead" src/hooks/lib/preferences-store.ts` → no output

Then run the full suite and commit.

### Step 5: Open `memory.db` through the ladder

In `src/hooks/lib/memory.ts`:
- **`openMemory` read branch**:
  - `const opened = openVersioned(file, { current: SCHEMA_VERSION })`.
  - When it is not `open`, return `{ status: opened.status }`.
  - Otherwise return `{ status: "open", memory: createMemory(opened.db, file, renames) }` inside a `try/catch` that closes the handle and returns `unreadable` on a throw, as today's catch-all does.
  - `readerAt` then has no work left. Delete it, since knip and the "orphaned code" rule require it.
- **`openMemory` write branch**:
  - `openVersionedForWrite(file, { current: SCHEMA_VERSION, busyMs: 10000 })`.
  - Map `failed` → `{ status: "unreadable" }` and `newer` → `{ status: "newer" }`.
  - On `open`, call `writerAt(db, file, version, renames)`, inside the same close-and-`unreadable` catch.
  - In `writerAt`, delete the `if (v === 0) { db.exec("PRAGMA journal_mode=WAL"); } else` part: the helper did it. Keep the snapshot for `v !== 0 && v < SCHEMA_VERSION`.
  - Read `writerAt` carefully: today it runs the snapshot only in the `else` of `v === 0`, i.e. for every `v` from 1 up to and excluding `SCHEMA_VERSION`, because `v === SCHEMA_VERSION` returned earlier. Keep that exact condition.
- **`storeVersion(root)`** → `return versionOf(memoryPath(root));`
- **`settleRefs` and `restoreMemory`**: change only `process.getBuiltinModule(...)` to `sqliteModule()`, and the `openForRead` import source.

**Verify**:
- `grep -rn 'getBuiltinModule("node:sqlite")' src` → exactly 2 lines, one in `src/hooks/lib/store-open.ts` and one in `src/hooks/lib/code-db.ts` (Step 6 removes the second)
- `bun test tests/memory.test.ts tests/snapshots.test.ts tests/dashboard.test.ts tests/injection.test.ts tests/digest-job.test.ts tests/store-open.test.ts` → 0 fail

### Step 6: Point `code-db.ts` and the docs at the shared pieces

- `src/hooks/lib/code-db.ts`: delete its private `userVersion` (lines 188-191) and import `userVersion` and `sqliteModule` from `./store-open.ts`. In `openCodeDb`, `const mod = sqliteModule();`. Change nothing else in `openCodeDb`. Note one difference to check: the shared `userVersion` wraps the value in `Number(...)`, while the private copy returned the raw value. Both compare equal to integers, so `version !== CODE_SCHEMA_VERSION` behaves the same.
- `CLAUDE.md`:
  - In the sentence quoted under "Current state", replace "goes through `src/hooks/lib/memory.ts` (`readStore`, `readStoreSync`, `storeStatus`, `storeVersion`), whose private `openForRead` opens" with "goes through `src/hooks/lib/store-open.ts` → `openForRead` (behind `memory.ts`'s `readStore`, `readStoreSync`, `storeStatus` and `storeVersion` and the preferences and session-text readers), which opens".
  - In the long "The shared core is `src/hooks/lib/`" paragraph, add after the `memory.ts (…)` entry: "`store-open.ts` (the version ladder the three migrated stores share: `openForRead`, `openVersioned`, `readVersioned`, `versionOf`, `openVersionedForWrite`, `userVersion`, `StoreRead`; `code.db` keeps its own rebuild ladder)".
- `grep -rn "openForRead\|userVersion\|StoreRead" src tests scripts CLAUDE.md`: every hit must import from or name `store-open.ts`, or be a use. Fix any comment that still says `memory.ts` owns them.

**Verify**:
- `grep -rn 'getBuiltinModule("node:sqlite")' src` → exactly 1 line
- `bun run typecheck && bun run format:check && bun run lint:health` → all exit 0
- `caffeinate -i bun run test` → 0 fail. Then commit.

## Test plan

- New file `tests/store-open.test.ts` with the 11 cases in Step 2. It pins the ladder's contract independently of any store, so a later store reuses a tested opener.
- Existing tests are the regression net for each store's statuses:
  - `tests/memory.test.ts`
  - `tests/preferences.test.ts`
  - `tests/text-store.test.ts` (busy/damaged at lines 35, 60-67, 78)
  - `tests/snapshots.test.ts` and `tests/self-update.test.ts`, which use `plantMemory("newer")` from `tests/helpers.ts:602`
  - `tests/session-text.test.ts`, `tests/passages.test.ts`
  - `tests/hooks-imports.test.ts`
- Verification: `caffeinate -i bun run test` → 0 fail in both lanes, with the new tests included.

## Done criteria

- [ ] `bun run typecheck` exits 0
- [ ] `bun run format:check` exits 0
- [ ] `bun run lint:health` exits 0 (knip: no unused export, so `readerAt` and the old copies are gone)
- [ ] `caffeinate -i bun run test` → 0 fail
- [ ] `bun test tests/store-open.test.ts` → at least 11 pass
- [ ] `grep -rn 'getBuiltinModule("node:sqlite")' src | wc -l` → `1`
- [ ] `grep -rn "function userVersion\|function openForRead" src` → only `src/hooks/lib/store-open.ts`
- [ ] `grep -rn "sessions.db\|SESSION_TEXT_FILE" src/hooks` → no output (the helper names no store)
- [ ] `grep -rn "readOnly" src/hooks/lib/store-open.ts` → no output
- [ ] `git status --porcelain` lists only in-scope files
- [ ] `plans/README.md` row for 017 updated

## STOP conditions

Stop and report back (do not improvise) if:

- The excerpts above differ from the live code in a way that plans 010 and 012 do not explain.
- Any existing test changes from pass to fail and the fix would mean changing a test's expected status, wait or message. This plan changes no behaviour, so a test that needs editing means the refactor is wrong.
- `tests/text-store.test.ts`'s busy or damaged cases fail. That is a busy store being read as damaged, which the invariant forbids.
- Making the helper fit one store seems to require it to name a file (`memory.db`, `preferences.db`, `sessions.db`) or import from `src/daemon/`.
- Plan 010 added permission handling that differs between the three stores' write opens, so one helper cannot carry it identically. Report the difference instead of choosing.
- A step's verification fails twice after a reasonable fix attempt.

## Maintenance notes

- A future store with migrations should open through `openVersioned` / `openVersionedForWrite` and add only its own `migrate`. Its status mapping goes in the caller, as the table above shows per store.
- `code.db` intentionally does not use the ladder: it is rebuilt, not migrated. A reviewer should reject a later change that routes it through `openVersioned` without changing its rebuild policy.
- Reviewers should check that every catch keeps the same mapping as the table. memory and preferences map **any** open failure, busy included, to `unreadable`; only sessions.db tells `busy` and `damaged` apart. Unifying that is a behaviour change, deliberately left out.
- The read wait (200 ms in `openForRead`) and the write waits stay per caller. If a store needs another read wait later, add a parameter to `openForRead` rather than a second opener.
