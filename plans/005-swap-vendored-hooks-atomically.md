# Plan 005: Re-vendoring swaps `.crank/hooks/` in place instead of deleting it first

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**: `git diff --stat f3a2e77..HEAD -- src/cli/vendor.ts src/cli/uninstall.ts tests/install-items.test.ts tests/init-uninstall.test.ts`
> If any in-scope file changed since this plan was written, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none. Plan 004 (upgrade repair isolation and lock) is independent; either order works.
- **Category**: bug
- **Planned at**: commit `f3a2e77`, 2026-12-16

## Why this matters

Every project runs its hooks straight from `.crank/hooks/`. For example, Claude's command is `[ ! -f "$CLAUDE_PROJECT_DIR"/.crank/hooks/<script> ] || bun "$CLAUDE_PROJECT_DIR"/.crank/hooks/<script>`.

`crank-mem upgrade` re-vendors that folder after every version change. This includes the daemon's automatic `upgrade --all` across all projects while agent sessions are live. Re-vendoring deletes the folder and then copies the new tree in. A hook that starts during the copy finds its entry file but a missing `lib/` module. bun then exits 1 and Claude Code shows a hook error. That breaks the project's core rule that every hook path exits 0, and the PostToolUse `subagent-brief.ts` hook fires on every tool call, so the window is easy to hit.

If the copy itself fails (disk full, permission denied), the old hooks are already gone, and every hook in that project fails until a later upgrade succeeds. Copying into a sibling folder first and swapping it in with two renames shrinks the gap from the whole copy to two renames, and keeps the old tree when the copy fails.

## Current state

Files:

- `src/cli/vendor.ts` — `vendorHooks` copies `src/hooks/` into `<project>/.crank/hooks/`. `vendoredHooksCurrent` compares the two trees byte for byte.
- `src/cli/install.ts` — the `vendoredHooks` install item calls `vendorHooks` from `apply` (init) and `repair` (upgrade). `repair` backs up the old tree first, and `attemptRepair` turns a throw into a warning and a failed repair.
- `src/cli/uninstall.ts` → `deleteOwnedFiles` — the list of names crank-mem owns inside `.crank/`, deleted by `uninstall --delete-crank`.
- `tests/install-items.test.ts` — in-process install-item tests (`initIn`, `upgradeIn`) with the re-vendor cases.
- `tests/init-uninstall.test.ts` — black-box init/uninstall tests.

`src/cli/vendor.ts:1-49` (whole file):

```ts
import * as fs from "node:fs";
import * as path from "node:path";
import { REPO_ROOT } from "./version.ts";

// Vendoring: recursive copy of src/hooks/ (the single implementation,
// lib/ included) into <project>/.crank/hooks/. The CLI imports the same lib
// from the running crank-mem — no duplicated core.

export function vendorHooks(crankDir: string): void {
  const src = path.join(REPO_ROOT, "src", "hooks");
  const dest = path.join(crankDir, "hooks");
  fs.rmSync(dest, { recursive: true, force: true });
  // Only the implementation ships. Without this, editor/OS droppings beside the
  // sources (.DS_Store, .swp) get copied into every target project.
  fs.cpSync(src, dest, {
    recursive: true,
    filter: (from) => !path.basename(from).startsWith("."),
  });
}

/**
 * Whether `<crankDir>/hooks/` holds exactly the running crank-mem's hook files, byte for
 * byte. Regular files only; a path with a dot-named segment is skipped on
 * either side, as vendorHooks skips it. False on any read error.
 */
export function vendoredHooksCurrent(crankDir: string): boolean {
  try {
    const clone = hookFiles(path.join(REPO_ROOT, "src", "hooks"));
    const vendored = hookFiles(path.join(crankDir, "hooks"));
    if (clone.size !== vendored.size) return false;
    for (const [rel, bytes] of clone) {
      const other = vendored.get(rel);
      if (!other || !bytes.equals(other)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function hookFiles(dir: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  for (const rel of fs.readdirSync(dir, { recursive: true, encoding: "utf-8" })) {
    if (rel.split(path.sep).some((seg) => seg.startsWith("."))) continue;
    const file = path.join(dir, rel);
    if (fs.lstatSync(file).isFile()) files.set(rel, fs.readFileSync(file));
  }
  return files;
}
```

`src/cli/install.ts:37-64`:

```ts
const vendoredHooks: InstallItem = {
  apply({ crankDir }) {
    vendorHooks(crankDir);
    return report();
  },
  // A version change re-vendors whether or not the trees differ; at the same
  // version, a pull or a hand edit that leaves .crank/hooks/ unlike the
  // running crank-mem's re-vendors too. The stamp moves only once the copy is
  // in place.
  repair(ctx) {
    const { crankDir, config } = ctx;
    const r = report();
    attemptRepair(r, "re-vendor .crank/hooks/", () => {
      const versionCurrent = config.vendored_version === cliVersion();
      if (versionCurrent && vendoredHooksCurrent(crankDir)) return;
      const hooksDir = path.join(crankDir, "hooks");
      if (fs.existsSync(hooksDir))
        fs.cpSync(hooksDir, path.join(ctx.backupDir(), "hooks"), { recursive: true });
      vendorHooks(crankDir);
      config.vendored_version = cliVersion();
      saveConfig(crankDir, config);
      if (versionCurrent)
        r.lines.push("  re-vendored .crank/hooks/, which differed from the running crank-mem");
    });
    return r;
  },
  remove: () => report(),
};
```

`src/cli/uninstall.ts:217-248` (the owned-names list; `"hooks"` is at line 237):

```ts
function deleteOwnedFiles(crankDir: string): string[] {
  const owned = [
    CONFIG_FILE,
    LOCAL_CONFIG_FILE,
    "anatomy-index.json",
    "anatomy.md",
    "anatomy-index.lock",
    CODE_DB,
    `${CODE_DB}-wal`,
    `${CODE_DB}-shm`,
    REPAIR_LOCK_FILE,
    MARKER_FILE,
    DEDUP_FILE,
    JOURNAL_FILE,
    LOG_FILE,
    CEREBRUM_FILE,
    ARCHIVE_FILE,
    BACKUP_DIR,
    path.join(BACKUPS_DIR, IMPORTED_DIR),
    SNAPSHOT_DIR,
    "hooks",
    MEMORY_FILE,
    `${MEMORY_FILE}-wal`,
    `${MEMORY_FILE}-shm`,
    SESSION_TEXT_FILE,
    `${SESSION_TEXT_FILE}-wal`,
    `${SESSION_TEXT_FILE}-shm`,
    USAGE_FILE,
    USAGE_ROTATED_FILE,
    USAGE_LOCK_FILE,
  ];
  for (const name of owned) fs.rmSync(path.join(crankDir, name), { recursive: true, force: true });
```

`uninstall.ts` does not import `vendor.ts` today. Its imports are at lines 1–36; for example, line 33 is `import { REPAIR_LOCK_FILE } from "./upgrade.ts";`.

Callers of `vendorHooks`, all of them: `src/cli/install.ts:39` and `:55`, and `tests/settings.test.ts:154`. The test calls it directly on a fresh project.

Why the two new sibling names are safe:

- **The drift and staleness checks never see them.** `vendoredHooksCurrent` reads only `<crankDir>/hooks/`.
- **The index never sees them.** It skips the whole hidden `.crank/` tree; see `src/hooks/lib/config.ts:321`, "`.crank itself` … never indexed".
- **Commit mode keeps them out of git.** In commit mode, `.crank/.gitignore` is `"/*\n!/.gitignore\n!/config.json\n!/journal.md\n!/hooks/\n"` (`src/cli/settings.ts:345`). So `hooks.next/` and `hooks.prev/` are ignored by `/*`; only `/hooks/` is allowlisted.
- **Their names do not start with `.`.** Use `hooks.next` and `hooks.prev`. The basename filter in `cpSync` applies to entries inside the source tree, not to the destination name, so a dot name would not break the copy. The point is that a plain name is visible, so a leftover is easy to spot.

Conventions:

- Comments keep only a current constraint. See the `withLock` comments in `src/hooks/lib/lock.ts`, for example `// Gone: nothing of ours to remove.`
- No new magic strings: export the two names from `vendor.ts` as one constant, and import it in `uninstall.ts`.
- When a behaviour is removed, rewrite every comment that describes it.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Typecheck | `bun run typecheck` | exit 0 |
| Format | `bun run format` then `bun run format:check` | exit 0 |
| Lint | `bun run lint:health` | exit 0 (warnings are normal) |
| Install-item tests | `bun test tests/install-items.test.ts` | all pass |
| Init/uninstall tests | `bun test tests/init-uninstall.test.ts` | all pass |
| Settings tests | `bun test tests/settings.test.ts` | all pass |
| Full suite | `caffeinate -i bun run test` | 0 fail (baseline at f3a2e77: 1,382 + 50 pass) |

The tests need `crank-mem setup` to have been run once on the machine. It has been run here.

## Scope

**In scope** (the only files you should modify):
- `src/cli/vendor.ts`
- `src/cli/uninstall.ts` (the owned-names list and one import)
- `tests/install-items.test.ts`
- `tests/init-uninstall.test.ts`

**Out of scope** (do NOT touch):
- `src/cli/install.ts`. Its backup-then-vendor order and `attemptRepair` wrapping stay as they are. A `vendorHooks` throw must still reach `attemptRepair`, which reports `could not re-vendor .crank/hooks/` and keeps `vendored_version` unchanged.
- `src/cli/settings.ts`: the hook command strings and the `.crank/.gitignore` allowlist.
- `src/hooks/**`: the hooks themselves.
- Making the swap truly atomic, for example with `renameat2(RENAME_EXCHANGE)` or a `hooks` symlink. Node has no exchange-rename. A symlink would break commit mode, which tracks `.crank/hooks/` in git as files. Two renames are the accepted trade-off.

## Git workflow

- Branch: `advisor/005-swap-vendored-hooks-atomically`
- One commit, Conventional Commits, saying why. Example: `fix(vendor): swap .crank/hooks/ in with renames so a hook starting mid-upgrade finds a whole tree`.
- Do NOT push or open a PR.

## Steps

### Step 1: Write the failing test: a failed copy keeps the old tree

In `tests/install-items.test.ts`, add a test right after `test("a failed re-vendor prints no summary line and exits 1", …)` (lines 823–841). Use the file's own helpers: `project()`, `initIn()` (line 51) and `upgradeIn()` (line 69).

```ts
test("a re-vendor whose copy fails keeps the old .crank/hooks/ tree whole", () => {
  const p = project();
  initIn(p);
  const hooks = path.join(p.crankDir, "hooks");
  fs.writeFileSync(path.join(hooks, "stop.ts"), "// edited\n");
  let up: Report;
  // A read-only .crank/ refuses the new sibling folder; the old code had already emptied hooks/ by then.
  fs.chmodSync(p.crankDir, 0o555);
  try {
    up = upgradeIn(p);
  } finally {
    fs.chmodSync(p.crankDir, 0o755);
  }
  expect(up.failed).toBe(true);
  expect(up.warnings.join("\n")).toContain("crank-mem: could not re-vendor .crank/hooks/ (");
  expect(fs.readFileSync(path.join(hooks, "stop.ts"), "utf-8")).toBe("// edited\n");
  expect(fs.existsSync(path.join(hooks, "lib"))).toBe(true);
  expect(fs.existsSync(path.join(p.crankDir, "hooks.next"))).toBe(false);
});
```

Notes:

- `Report` is already imported in this file as `import type { Report } from "../src/cli/install-support.ts";`.
- The "changed bytes" edit makes a same-version repair re-vendor. The `treeCases` entry at lines 770–781 does the same.
- Why it fails today: with `.crank/` at 0o555, the old `fs.rmSync(dest, { recursive: true })` deletes every file inside `hooks/`, because `hooks/` itself is writable. It then fails only when it tries to remove `hooks/` from `.crank/`. So `stop.ts` and `lib/` are gone.
- The repair's backup step writes under `.crank/backups/<stamp>/`. `initIn` already created `.crank/backups/`, which stays writable, so the backup succeeds and the failure happens inside `vendorHooks`.

**Verify (RED)**: `bun test tests/install-items.test.ts -t "copy fails keeps the old"` → 1 fail, on the `stop.ts` read (`ENOENT`) or the `lib` existence check.

### Step 2: Copy into `hooks.next`, then swap with two renames

Rewrite `vendorHooks` in `src/cli/vendor.ts` to this shape. Keep the dot-name filter and its comment.

```ts
/** The sibling folders a re-vendor stages in; a run killed mid-swap leaves them, and the next one deletes them. */
export const VENDOR_STAGING_DIRS = ["hooks.next", "hooks.prev"] as const;

export function vendorHooks(crankDir: string): void {
  const src = path.join(REPO_ROOT, "src", "hooks");
  const dest = path.join(crankDir, "hooks");
  const [next, prev] = VENDOR_STAGING_DIRS.map((name) => path.join(crankDir, name)) as [string, string];
  for (const dir of [next, prev]) fs.rmSync(dir, { recursive: true, force: true });
  try {
    // Only the implementation ships. Without this, editor/OS droppings beside the
    // sources (.DS_Store, .swp) get copied into every target project.
    fs.cpSync(src, next, {
      recursive: true,
      filter: (from) => !path.basename(from).startsWith("."),
    });
  } catch (err) {
    fs.rmSync(next, { recursive: true, force: true });
    throw err;
  }
  // Hooks run from .crank/hooks/ while this runs; only the instant between the two renames lacks it.
  const hadOld = fs.existsSync(dest);
  if (hadOld) fs.renameSync(dest, prev);
  try {
    fs.renameSync(next, dest);
  } catch (err) {
    if (hadOld) fs.renameSync(prev, dest);
    throw err;
  }
  try {
    fs.rmSync(prev, { recursive: true, force: true });
  } catch {
    // A leftover hooks.prev/ costs nothing; the next re-vendor deletes it.
  }
}
```

Rules:

- A throw from `cpSync` must leave `dest` untouched, and must still propagate so that `attemptRepair` in `install.ts` reports it.
- Keep the file's header comment (lines 5–7) accurate. It still describes a recursive copy into `.crank/hooks/`; add nothing that restates the code.
- If `rmSync` on a leftover `hooks.next`/`hooks.prev` throws, let it propagate. That happens only when `.crank/` itself is unwritable, and then the swap could not succeed anyway; `dest` is still untouched at that point.

**Verify (GREEN)**: `bun test tests/install-items.test.ts -t "copy fails keeps the old"` → 1 pass.
**Verify**: `bun test tests/install-items.test.ts tests/settings.test.ts` → all pass, 0 fail. This includes every `treeCases` test (lines 755–821) and `"a failed re-vendor prints no summary line and exits 1"`.

### Step 3: Clear leftovers on re-vendor (test)

Add to `tests/install-items.test.ts`, after the step 1 test:

```ts
test("a re-vendor deletes the hooks.next and hooks.prev an interrupted run left", () => {
  const p = project();
  initIn(p);
  for (const name of ["hooks.next", "hooks.prev"]) {
    fs.mkdirSync(path.join(p.crankDir, name, "lib"), { recursive: true });
    fs.writeFileSync(path.join(p.crankDir, name, "stop.ts"), "// stale\n");
  }
  fs.writeFileSync(path.join(p.crankDir, "hooks", "stop.ts"), "// edited\n");
  const up = upgradeIn(p);
  expect(up.failed).toBe(false);
  expect(up.lines).toContain(REVENDORED);
  expect(fs.existsSync(path.join(p.crankDir, "hooks.next"))).toBe(false);
  expect(fs.existsSync(path.join(p.crankDir, "hooks.prev"))).toBe(false);
  expect(
    sameBytes(path.join(p.crankDir, "hooks", "stop.ts"), path.join(REPO_ROOT, "src/hooks/stop.ts")),
  ).toBe(true);
});
```

`REVENDORED` (line 736) and `sameBytes` (line 753) are module-level in this file. Place the test after line 753 so both are defined above it.

**Verify**: `bun test tests/install-items.test.ts -t "interrupted run left"` → 1 pass. It passes with step 2's code.

### Step 4: `uninstall --delete-crank` deletes the staging folders

1. In `src/cli/uninstall.ts`, add `import { VENDOR_STAGING_DIRS } from "./vendor.ts";` among the `./…` imports, near line 33. In `deleteOwnedFiles`, add `...VENDOR_STAGING_DIRS,` to the `owned` array right after `"hooks",`.
2. In `tests/init-uninstall.test.ts`, right after the test `"--delete-crank removes .crank/ when only crank-mem's audit backup is left"` (lines 314–327), add a test modelled on it:

```ts
test("--delete-crank also removes a hooks.next and hooks.prev an interrupted re-vendor left", () => {
  const { root, codexHome } = makeProject();
  cli(root, codexHome, "init", "--yes", "--codex", "skip");
  for (const name of ["hooks.next", "hooks.prev"])
    fs.mkdirSync(path.join(root, ".crank", name, "lib"), { recursive: true });
  const un = cli(root, codexHome, "uninstall", "--yes", "--delete-crank");
  expect(un.status).toBe(0);
  expect(un.stdout).toContain("  deleted .crank/\n");
  expect(fs.existsSync(path.join(root, ".crank"))).toBe(false);
});
```

**Verify (RED before item 1, GREEN after)**: `bun test tests/init-uninstall.test.ts -t "interrupted re-vendor left"`. Without item 1, stdout says `kept what other tools wrote: hooks.next, hooks.prev`. With it, 1 pass.
**Verify**: `bun test tests/init-uninstall.test.ts` → all pass.

### Step 5: Run every gate

**Verify**:

- `bun run typecheck` → exit 0.
- `bun run format:check` → exit 0. If it fails, run `bun run format`, then check `git status`.
- `bun run lint:health` → exit 0. knip must not report `VENDOR_STAGING_DIRS` as unused; `uninstall.ts` imports it.
- `caffeinate -i bun run test` → 0 fail. If only `tests/tool-lock.test.ts` fails, rerun it alone before calling it a regression; it is a known flake.

## Test plan

New tests:

1. `tests/install-items.test.ts` → `"a re-vendor whose copy fails keeps the old .crank/hooks/ tree whole"` — the regression. It fails on the old rm-then-copy and passes on the swap.
2. `tests/install-items.test.ts` → `"a re-vendor deletes the hooks.next and hooks.prev an interrupted run left"` — leftover cleanup.
3. `tests/init-uninstall.test.ts` → `"--delete-crank also removes a hooks.next and hooks.prev an interrupted re-vendor left"` — uninstall owns the names.

Patterns:

- The `treeCases` loop and `"a failed re-vendor prints no summary line and exits 1"` in `tests/install-items.test.ts:755-841`.
- `"--delete-crank removes .crank/ when only crank-mem's audit backup is left"` in `tests/init-uninstall.test.ts:314-327`.

The race itself (a hook starting between the two renames) is not tested. A test would be timing-dependent, and this repo avoids such tests (see CLAUDE.md on race tests).

## Done criteria

- [ ] `bun test tests/install-items.test.ts tests/init-uninstall.test.ts tests/settings.test.ts` passes, with the 3 new tests present
- [ ] `grep -n "fs.rmSync(dest" src/cli/vendor.ts` returns nothing
- [ ] `grep -n "VENDOR_STAGING_DIRS" src/cli/uninstall.ts` shows the import and the use
- [ ] `bun run typecheck`, `bun run format:check` and `bun run lint:health` exit 0
- [ ] `caffeinate -i bun run test` reports 0 fail
- [ ] `git status` shows only the four in-scope files (and `plans/README.md`) modified
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back if:

- The step 1 test passes before step 2. Your platform's `rmSync` behaves differently on a read-only parent, so the test does not reproduce the bug; report the OS and the runtime version (`bun --version`). Do not redesign the test silently.
- The test process runs as root (`process.getuid?.() === 0`), so `chmod 0o555` does not refuse writes.
- `vendorHooks` turns out to have a caller other than `src/cli/install.ts` and `tests/settings.test.ts` (`grep -rn vendorHooks src scripts tests`).
- An existing `treeCases` test or `"a failed re-vendor prints no summary line and exits 1"` fails after step 2. That test chmods `.crank/backups/`, not `.crank/`, so it should be unaffected; a failure means the failure order changed.
- The change appears to need edits to `src/cli/install.ts` or to the hook command strings.

## Maintenance notes

- `.crank/hooks/` is now missing only for the instant between `renameSync(dest, prev)` and `renameSync(next, dest)`. A hook that started earlier and imports `lib/` lazily can still load a mix of old and new files, but each file it finds is whole.
- `hooks.next` and `hooks.prev` are crank-mem-owned names in `.crank/`. A future feature must not use them, and any new "files crank owns" list (backups, git allowlists) should include them through `VENDOR_STAGING_DIRS`.
- If plan 004 lands, every `upgrade` holds `.crank/repair.lock` while it vendors, so two repairs never stage into the same `hooks.next` at once. `init` does not take that lock; a concurrent `init` and `upgrade` on one project is not supported.
- Reviewers should check that a `cpSync` failure leaves `hooks/` untouched and still propagates, and that the rollback rename runs when the second rename fails.
