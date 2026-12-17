# Plan 010: Create crank-mem's folders and stores readable by their owner only

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**: `git diff --stat f3a2e77..HEAD -- install.sh src/hooks/lib/user-state.ts src/hooks/lib/memory.ts src/daemon/text-store.ts src/hooks/lib/preferences-store.ts src/cli/init.ts src/cli/tool-install.ts src/cli/upgrade.ts tests/permissions.test.ts`
> If any in-scope file changed since this plan was written, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition. Plans 004 and 005 also edit
> `src/cli/upgrade.ts`; if they landed first, re-read `repairProject` and
> apply Step 5 to the live code — a changed `repairAll` is not drift for this plan.

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none (run after plans 004 and 005 if they are pending, since all three edit `src/cli/upgrade.ts`)
- **Category**: security
- **Planned at**: commit `f3a2e77`, 2026-12-16

## Why this matters

Claude Code keeps its transcripts in `~/.claude/projects`, mode `drwx------`. crank-mem
copies conversation text out of them into `.crank/sessions.db`, observations into
`.crank/memory.db` and the user's preferences into `~/.crank/preferences.db`, but
creates all of these with the default modes. On the planning machine:
`~/.crank` is `drwxr-xr-x`, `.crank/` is `drwxr-xr-x`, and `memory.db`, `sessions.db`
and `preferences.db` are `-rw-r--r--`. On a shared Linux box where home folders are
`0755`, any other local user can read every stored conversation. (macOS home folders
are `0750`, which hides it there.) After this plan, `~/.crank` and each `.crank/` are
`0700`, the three stores are created `0600`, and `upgrade` tightens installs made
before this change.

## Current state

The one helper that already intends `0700`, `src/hooks/lib/user-state.ts:73-77`:

```ts
export function ensureCrankHome(): string {
  const home = crankHome();
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  return home;
}
```

`mkdirSync`'s `mode` applies only to a folder it creates. Two earlier creators make
`~/.crank` first with default modes, so the `0700` never applies:

`install.sh:74-76`:

```sh
# mktemp -d fails when the parent is missing, as it is on a fresh home.
mkdir -p "$HOME_DIR/versions" || die "could not create $HOME_DIR/versions"
INCOMING=$(mktemp -d "$HOME_DIR/versions/.incoming-XXXXXX") || die "could not create a download dir in $HOME_DIR/versions"
```

`src/cli/tool-install.ts:181` (inside `fetchRelease`, used by `self-update`):

```ts
    fs.mkdirSync(versionsDir(), { recursive: true });
```

The project's `.crank/` is created by `init`, `src/cli/init.ts:111`:

```ts
  fs.mkdirSync(crankDir, { recursive: true });
```

The three stores are created by SQLite with default modes:

`src/hooks/lib/memory.ts:357-360` (`openMemory`, write mode):

```ts
    } else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      db = new mod.DatabaseSync(file, { timeout: 10000 });
    }
```

`src/daemon/text-store.ts:157-159` (`openTextForWrite`):

```ts
    const dir = storeDir(root);
    fs.mkdirSync(dir, { recursive: true });
    db = new mod.DatabaseSync(sessionTextPath(root), { timeout: busyMs });
```

`src/hooks/lib/preferences-store.ts:115-116` (`openPreferencesForWrite`):

```ts
    fs.mkdirSync(path.dirname(file), { recursive: true });
    db = new mod.DatabaseSync(file, { timeout: 10000 });
```

SQLite creates a store's `-wal` and `-shm` files with the store file's own mode, so
creating the store file `0600` before SQLite opens it covers all three. An empty
(zero-byte) file is a valid empty SQLite database.

`upgrade` repairs each project in `repairProject`, `src/cli/upgrade.ts:129-130`,
where each step is its own guarded call that never fails the repair:

```ts
  refreshCodeFacts(root, crankDir);
  removeRetiredFiles(crankDir);
```

`removeRetiredFiles` (`src/cli/upgrade.ts:175-191`) is the exemplar for such a step:
a `try`/`catch` that prints `crank-mem: could not …` on failure.

Everything else crank-mem writes under these two folders (snapshots under
`backups/`, `usage.jsonl`, `debug.log`, the spool, `projects.json`, `user.json`)
needs no mode of its own once its folder is `0700`; this plan does not touch them.

Git and commit mode: in commit mode `.crank/config.json`, `.crank/.gitignore` and
`.crank/hooks/` are tracked. Git records no folder modes and, for files, only the
executable bit, so `0700` on `.crank/` and `0600` on the untracked stores change
nothing git sees. Do **not** chmod tracked files.

Hook rule (CLAUDE.md): "Hooks are advisory-only: every path exits 0." `ensureCrankHome`
runs inside hooks, so the tightening it does must never throw.

Conventions: comments keep only a current constraint (exemplar: the `withLock`
comments in `src/hooks/lib/lock.ts`); active voice, plain words. `src/hooks/lib/`
imports only `node:` modules (`tests/hooks-imports.test.ts`).

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Typecheck | `bun run typecheck` | exit 0 |
| Format | `bun run format` then `bun run format:check` | exit 0 |
| Lint | `bun run lint:health` | exit 0 (warnings are normal) |
| New test file | `bun test tests/permissions.test.ts` | all pass |
| Full suite | `caffeinate -i bun run test` | 0 fail (baseline at f3a2e77: 1,382 + 50 pass) |

Tests need `crank-mem setup` run once on the machine. `tests/tool-lock.test.ts`
fails now and then under the parallel lane; rerun it alone before reading it as a
regression.

## Scope

**In scope** (the only files you should modify):
- `install.sh`
- `src/hooks/lib/user-state.ts`
- `src/hooks/lib/memory.ts` (the write branch of `openMemory` only)
- `src/daemon/text-store.ts` (the create lines of `openTextForWrite` only)
- `src/hooks/lib/preferences-store.ts` (the create lines of `openPreferencesForWrite` only)
- `src/cli/init.ts` (line 111 only)
- `src/cli/tool-install.ts` (line 181 only)
- `src/cli/upgrade.ts` (one new guarded step in `repairProject`)
- `tests/permissions.test.ts` (create)

**Out of scope** (do NOT touch):
- `code.db` (`src/hooks/lib/code-db.ts`) — it holds file descriptions and symbols the repository already exposes; the `0700` `.crank/` covers it.
- Snapshot, usage, debug, spool and registry writers — covered by the folder mode.
- Any tracked file's mode, and `.crank/hooks/`.
- `umask` for the whole of `install.sh` — `tar` would then extract the release with owner-only modes too; this plan sets the mode only where folders are created.
- The dashboard token file (`dashboard.json`) — already `0600`.

## Git workflow

- Branch: `advisor/010-create-stores-owner-only`
- Conventional Commits explaining why; this is a security fix, so add a body. Suggested: `fix(store): create crank-mem folders and stores readable by their owner only`. Example of repo style: `fix(hooks): deliver the subagent brief on the subagent's first tool call`.
- Do NOT push or open a PR.

## Steps

### Step 1: Two private-mode helpers in user-state.ts

In `src/hooks/lib/user-state.ts` add and export:

```ts
/** Removes group and other access from `file` when it has any; never throws, since hooks call it. */
export function restrictToOwner(file: string): void {
  try {
    const mode = fs.statSync(file).mode & 0o777;
    if ((mode & 0o077) !== 0) fs.chmodSync(file, mode & 0o700);
  } catch {
    // A file that vanished or that another user owns keeps its mode.
  }
}

/** Creates `file` empty with mode 0600 when missing, so SQLite opens it, and its -wal and -shm, owner-only. */
export function createPrivateFile(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.closeSync(fs.openSync(file, "a", 0o600));
}
```

Then make `ensureCrankHome` call `restrictToOwner(home)` after its `mkdirSync`, so a
`~/.crank` that `install.sh` or an older release created `0755` is tightened the
first time any command or hook asks for the home.

**Verify**: `bun run typecheck` → exit 0; `bun test tests/hooks-imports.test.ts` → pass.

### Step 2: Create the stores 0600

- `src/hooks/lib/memory.ts:357-360`: replace the `mkdirSync` line with `createPrivateFile(file);` (keep `new mod.DatabaseSync(...)`). Import `createPrivateFile` from `./user-state.ts`; remove the `fs` / `path` imports only if nothing else in the file uses them (it does — check with `bunx tsc --noEmit --noUnusedLocals` before removing anything).
- `src/daemon/text-store.ts:157-159`: replace `fs.mkdirSync(dir, { recursive: true });` with `createPrivateFile(sessionTextPath(root));`. If `dir` is then unused, delete the `const dir = …` line.
- `src/hooks/lib/preferences-store.ts:115`: replace the `mkdirSync` line with `createPrivateFile(file);`.

These stay inside each function's existing `try`, so a failure still returns `unreadable` as today.

**Verify**: `bun run typecheck` → exit 0; `bun test tests/memory.test.ts tests/text-store.test.ts tests/preferences.test.ts` → all pass.

### Step 3: Create the folders 0700

- `src/cli/init.ts:111`: `fs.mkdirSync(crankDir, { recursive: true, mode: 0o700 });` and then `restrictToOwner(crankDir);` (a `.crank/` left by another tool or an earlier install already exists, so `mode` alone would not apply). Import `restrictToOwner` from `../hooks/lib/user-state.ts`.
- `src/cli/tool-install.ts:181`: call `ensureCrankHome();` on the line before it (already imported at `tool-install.ts:9`), and give the `mkdirSync` `mode: 0o700`.
- `install.sh:75`: create the folders under a private umask in a subshell, so only these `mkdir`s change:
  ```sh
  (umask 077 && mkdir -p "$HOME_DIR/versions") || die "could not create $HOME_DIR/versions"
  ```

**Verify**: `sh -n install.sh` → no output, exit 0; `bun run typecheck` → exit 0.

### Step 4: Check that SQLite gives -wal and -shm the store's mode

Run once in a scratch dir (never in the repo):

```sh
D=$(mktemp -d) && cd "$D" && bun -e '
import { createPrivateFile } from "'"$OLDPWD"'/src/hooks/lib/user-state.ts";
const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
createPrivateFile("s/t.db");
const db = new DatabaseSync("s/t.db"); db.exec("PRAGMA journal_mode=WAL; CREATE TABLE x(a); INSERT INTO x VALUES (1);");
' && ls -l s && cd / && rm -rf "$D"
```

(Run it from the repo root so `$OLDPWD` is the repo.)

**Verify**: `t.db`, `t.db-wal` and `t.db-shm` all show `-rw-------`, and `s` is a directory you own. If `-wal` or `-shm` shows group or other read bits, STOP.

### Step 5: Tighten existing installs on upgrade

In `src/cli/upgrade.ts`, add a private function modelled on `removeRetiredFiles`
(lines 175-191):

```ts
/** Removes group and other access from .crank/ and its stores; a failure costs only this step. */
function restrictStoreModes(crankDir: string): void {
  restrictToOwner(crankDir);
  for (const name of [MEMORY_FILE, SESSION_TEXT_FILE])
    for (const suffix of ["", "-wal", "-shm"]) restrictToOwner(path.join(crankDir, name + suffix));
}
```

(`restrictToOwner` never throws, so no `try` is needed.) `MEMORY_FILE` is exported by
`src/hooks/lib/memory.ts:58`; `SESSION_TEXT_FILE` by `src/daemon/text-store.ts:35`.
Call `restrictStoreModes(crankDir);` right after `removeRetiredFiles(crankDir);` in
`repairProject`. `~/.crank` is tightened by `ensureCrankHome` (Step 1), which
`init` and `upgrade` both reach through the registry install item (`src/cli/install.ts:65-73`, `ensureRegistered` → `registerProject` → `ensureCrankHome`); `preferences.db` sits inside it.

**Verify**: `bun run typecheck` → exit 0; `bun test tests/install-items.test.ts tests/cli-commands.test.ts` → all pass.

### Step 6: Tests

Create `tests/permissions.test.ts`. Model the CLI runs on
`tests/install-items.test.ts:24-27` (`cli()` calls `stopDigests(crankHome)` then
`runCli(cwd, args, { CODEX_HOME, CRANK_HOME })`) and use `makeProject`,
`makeCrankHome`, `seedMemory` from `tests/helpers.ts`. Compare `fs.statSync(p).mode & 0o777`.

1. **"init makes .crank owner-only and tightens a crank home created 0755"** — `const home = makeCrankHome(); fs.chmodSync(home, 0o755);` run `init --yes` with that `CRANK_HOME`; expect `.crank` mode `0o700` and `home` mode `0o700`.
2. **"init tightens a .crank that already exists 0755"** — `fs.mkdirSync(path.join(root, ".crank"), { mode: 0o755 }); fs.chmodSync(…, 0o755)` before `init`; expect `0o700` after.
3. **"a new memory.db, sessions.db and preferences.db are 0600"** — after `init`, `seedMemory(root, [])` (in-process, runs `openMemory` write) and expect `.crank/memory.db` (and `-wal` if it exists) `0o600`; call `openTextForWrite(root)` from `src/daemon/text-store.ts`, close the store it returns, and expect `.crank/sessions.db` `0o600`; call `openPreferencesForWrite(home)` from `src/hooks/lib/preferences-store.ts`, close it, and expect `<home>/preferences.db` `0o600`. (Check each returned `status` is `"open"` first.)
4. **"upgrade tightens stores and .crank made by an older release"** — after test 3's setup, `fs.chmodSync` `.crank` to `0o755` and `memory.db`/`sessions.db` to `0o644`; run `upgrade`; expect `0o700` and `0o600`.
5. **"a store another tool shares stays readable for git"** — in commit mode (`init --yes --git commit`), expect `git -C <root> status --porcelain .crank` after `upgrade` to equal its output before `upgrade` (no mode change shows up). Skip this test if it needs a commit setup beyond `makeProject`'s; it is a guard, not the core.

**Verify**: `bun test tests/permissions.test.ts` → all pass.

### Step 7: Full gates

**Verify**:
- `bun run format` then `bun run format:check` → exit 0
- `bun run typecheck` → exit 0
- `bun run lint:health` → exit 0
- `caffeinate -i bun run test` → 0 fail

## Test plan

- New `tests/permissions.test.ts` with tests 1-4 (and 5 if straightforward): folder modes after `init`, tightening of a pre-existing `0755` home and `.crank/`, `0600` for each of the three stores at creation, and `upgrade` tightening an older install.
- Existing tests that cover the touched opens and must stay green: `tests/memory.test.ts`, `tests/text-store.test.ts`, `tests/preferences.test.ts`, `tests/snapshots.test.ts`, `tests/init-uninstall.test.ts` (its restore is byte-identical; `uninstall` removes `.crank/`).
- The suite runs on macOS here; the same assertions hold on Linux (mode bits, not ACLs).

## Done criteria

- [ ] `bun run typecheck`, `bun run format:check`, `bun run lint:health` exit 0
- [ ] `caffeinate -i bun run test` exits 0; `tests/permissions.test.ts` exists and passes
- [ ] `grep -n "createPrivateFile" src/hooks/lib/memory.ts src/daemon/text-store.ts src/hooks/lib/preferences-store.ts` shows one call in each
- [ ] `grep -n "umask 077" install.sh` shows the subshell line
- [ ] `git status --short` lists only in-scope files
- [ ] `plans/README.md` status row for 010 updated

## STOP conditions

Stop and report back (do not improvise) if:

- Step 4 shows `-wal` or `-shm` created with group or other bits.
- An existing test asserts a store or folder mode, or byte-compares a folder listing that now differs.
- `tests/init-uninstall.test.ts`'s restore test fails on a mode difference — do not change that test; report.
- Making a store `0600` appears to need a change in `code-db.ts`, a snapshot writer or a tracked file.

## Maintenance notes

- Any new store crank-mem adds must be created through `createPrivateFile`, or live under one of the two `0700` folders.
- A `.crank/` that a container or another user account must read (for example a bind mount used by a different uid) will now be unreadable to it; that is the intended trade-off. Say so in release notes.
- Reviewers: check that `ensureCrankHome`'s new call never throws on a hook path, and that no tracked file's mode changed (`git diff --summary` shows no `mode change` lines).
