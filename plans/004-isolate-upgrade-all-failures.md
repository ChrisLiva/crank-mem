# Plan 004: One project's failed repair never stops `upgrade --all`, and every repair takes the repair lock

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**: `git diff --stat f3a2e77..HEAD -- src/cli/upgrade.ts tests/setup.test.ts CLAUDE.md`
> If any in-scope file changed since this plan was written, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none. Plan 005 (atomic vendor swap) also touches the upgrade path, but in another file; either order works.
- **Category**: bug
- **Planned at**: commit `f3a2e77`, 2026-12-16

## Why this matters

`crank-mem upgrade --all` repairs every project in `~/.crank/projects.json`. It runs from `self-update`, `rollback`, `self-install` and the daemon's automatic update. If the repair of one project throws, the error escapes the loop, the command dies with a stack trace, and every project after it in the registry keeps old hooks and unmigrated stores. One way to trigger it: that project's `.crank/config.json` cannot be written. The code's own comments promise that a failure costs "never … a later project of `--all`", and that promise does not hold today.

Separately, a plain `crank-mem upgrade` repairs its project without the repair lock. So it can run at the same moment as the daemon's `upgrade --all` on the same project. The two would then write `config.json`, the agents' settings files and `.crank/hooks/` over each other.

## Current state

Files:

- `src/cli/upgrade.ts` — the `upgrade` command:
  - `run` dispatches between `--all` and a single project.
  - `repairProject` runs one repair, optionally under the repair lock.
  - `repairAll` loops over the registry.
  - `repairSync` is the repair body.
- `src/hooks/lib/lock.ts` → `withLock(crankDir, budgetMs, fn, lockFile)`:
  - returns `fn()`'s result, or `null` when the lock is not won within `budgetMs`;
  - re-throws whatever `fn` throws, after releasing the lock in a `finally`.
- `src/cli/install-support.ts` → `attemptRepair` is the existing pattern for "a throw costs only this step". Match its message shape.
- `tests/setup.test.ts` → `describe("upgrade --all")` (lines 270–364) holds the black-box tests to extend.
- `CLAUDE.md`: two sentences describe the repair lock as `--all`-only and need rewording.

`src/cli/upgrade.ts:50-62`
```ts
export async function run(args: string[]): Promise<number> {
  printUpdateNotice();
  const { flags } = parseArgs(args, COMMANDS.upgrade.value);
  if (flags.all === true) {
    const toolFailed = upgradeTool();
    return (await repairAll()) === 1 || toolFailed ? 1 : 0;
  }
  const project = openProject();
  if (!project) return 1;
  const toolFailed = upgradeTool();
  const repaired = await repairProject(project.root, { lock: false });
  return repaired === "failed" || toolFailed ? 1 : 0;
}
```

`src/cli/upgrade.ts:39-48` (the header comment; it says only `--all` locks)
```ts
// Non-interactive. Once per run it installs the tool's packages and, in a
// clone, rebuilds a dashboard not built for this version. `--all` repairs every
// registered project, each under its repair lock. Of config.json it updates
// only vendored_version, a missing codex and a missing name, and it moves
// clone_root to config.local.json; it brings code.db's file facts current and
// deletes the retired anatomy files, announces session text once and starts the
// daemon for digested sessions that lack their text; a `config.local.json` that
// does not parse fails the repair.
// Exits 1 when any repair failed, after every step has run. src/cli/install.ts → ITEMS holds
// the per-item repair rules.
```

`src/cli/upgrade.ts:97-133`
```ts
/** The lock `--all` holds while it repairs a project, so two repairs of one project never overlap. */
export const REPAIR_LOCK_FILE = "repair.lock";

/** The files the anatomy kept before code.db; `upgrade` deletes them. */
const RETIRED_ANATOMY_FILES = ["anatomy.md", "anatomy-index.json", "anatomy-index.lock"];

/**
 * Repairs the project at `root`; `"missing"` when it has no config. With
 * `lock`, the repair runs under its repair lock, headed by the root it
 * repairs, and a lock not won within the CLI budget is `"busy"`.
 */
export async function repairProject(
  root: string,
  opts: { lock: boolean },
): Promise<"ok" | "failed" | "busy" | "missing"> {
  const crankDir = path.join(root, CRANK_DIR);
  if (!fs.existsSync(path.join(crankDir, CONFIG_FILE))) return "missing";
  if (brokenLocalConfig(crankDir)) return "failed";
  const repair = () => (repairSync(root, crankDir) ? "failed" : "ok");
  // withLock's callback is synchronous, so the whole repair stays inside it.
  const result = opts.lock
    ? withLock(
        crankDir,
        CLI_LOCK_BUDGET_MS,
        () => {
          console.log(`crank-mem: repairing ${root}`);
          return repair();
        },
        REPAIR_LOCK_FILE,
      )
    : repair();
  if (result === null) return "busy";
  refreshCodeFacts(root, crankDir);
  removeRetiredFiles(crankDir);
  sessionTextStep(root, crankDir);
  return result;
}
```

`src/cli/upgrade.ts:193-203`
```ts
/** Repairs every registered project in registry order; 1 when any repair failed. */
export async function repairAll(): Promise<number> {
  let status = 0;
  for (const root of registeredRoots()) {
    const result = await repairProject(root, { lock: true });
    if (result === "missing") console.log(`${root}: missing, skipped`);
    else if (result === "busy") console.log(`${root}: busy, skipped`);
    else if (result === "failed") status = 1;
  }
  return status;
}
```

`src/cli/upgrade.ts:216-224` and `:242-243`: two `saveConfig` calls with no guard. `saveConfig` (`src/hooks/lib/config.ts:196-213`) throws on an fs write error, or when `config.local.json` stops parsing.

```ts
  // An install from before clone_root existed, or one whose clone has moved, is
  // at the current version but cannot report drift — so a same-version upgrade
  // repairs the field instead of waiting for the next release to arm the check.
  // A clone_root still in config.json moves to config.local.json on the save.
  const tool = toolRoot();
  if (config.clone_root !== tool || "clone_root" in raw) {
    config.clone_root = tool;
    saveConfig(crankDir, config);
  }
```
```ts
  const stamped = { ...config, codex: resolveCodex(root, config) };
  if (idWritten || !("codex" in raw && "name" in raw)) saveConfig(crankDir, stamped);
```

The existing pattern to match, `src/cli/install-support.ts:93-100`:

```ts
export function attemptRepair(r: Report, action: string, steps: () => void): void {
  try {
    steps();
  } catch (err) {
    r.warnings.push(`crank-mem: could not ${action} (${errorMessage(err)})`);
    r.failed = true;
  }
}
```

`errorMessage` is already imported in `upgrade.ts`, from `../hooks/lib/config.ts`.

`src/cli/main.ts` has no top-level catch (`process.exit(await main());` at line 76). So a throw out of `repairSync` ends the whole process with a stack trace.

Callers of `repairProject`: only `run` (line 60) and `repairAll` (line 197), both in `upgrade.ts`. `REPAIR_LOCK_FILE` is also imported by `src/cli/uninstall.ts:33`, which only deletes the file; that file needs no change.

CLAUDE.md sentences that describe the lock as `--all`-only. Each one is a fragment of a long line, so use your editor's search:

- line 39: `` holds `REPAIR_LOCK_FILE`, the lock `upgrade --all` takes per project. ``
- line 49: `` `withLock` serves the usage and untouched files and `upgrade --all`'s per-project repair. ``

Conventions:

- Comments keep only a current constraint. See the `withLock` comments in `src/hooks/lib/lock.ts`.
- Prose uses the active voice and plain words.
- When a behaviour changes, rewrite every comment that describes the old behaviour.
- Tests are black-box: run the CLI as a child process with `runCli` (`tests/helpers.ts`) and assert exit status, stdout and stderr, and files on disk.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Typecheck | `bun run typecheck` | exit 0 |
| Format | `bun run format` then `bun run format:check` | exit 0 |
| Lint | `bun run lint:health` | exit 0 (warnings are normal) |
| The test file | `bun test tests/setup.test.ts` | all pass, 0 fail |
| Related tests | `bun test tests/install-items.test.ts tests/import.test.ts tests/init-uninstall.test.ts` | all pass |
| Full suite | `caffeinate -i bun run test` | 0 fail (baseline at f3a2e77: 1,382 + 50 pass) |

The tests need `crank-mem setup` to have been run once on the machine. It has been run here.

## Scope

**In scope** (the only files you should modify):
- `src/cli/upgrade.ts`
- `tests/setup.test.ts`
- `CLAUDE.md` (only the two sentences named above)

**Out of scope** (do NOT touch):
- `src/hooks/lib/lock.ts`. `withLock` steals a stale lock by rename (`trySteal`), and two stealers can both end up holding it. `tool.lock` fixed that race with `stealIfBody` plus a marker file (`src/cli/tool-install.ts`). Moving `withLock` to that scheme is a separate, riskier change that touches every lock user (usage, untouched, repair). Do not attempt it here.
- `src/cli/install.ts`, `src/cli/install-support.ts`, `src/cli/vendor.ts`: the per-item repairs already catch their own errors.
- `src/hooks/lib/config.ts` → `saveConfig`: its throwing contract is used elsewhere.
- `README.md`. Its `upgrade [--all]` paragraph says `--all` skips "a project whose repair lock is held", which stays true.

## Git workflow

- Branch: `advisor/004-isolate-upgrade-all-failures`
- Two commits, in Conventional Commits style, each explaining why:
  1. `fix(upgrade): keep repairing the other projects when one repair throws`
  2. `fix(upgrade): take the repair lock in a single-project upgrade too`
- Do NOT push or open a PR.

## Steps

### Step 1: Write the failing test for a throwing repair

In `tests/setup.test.ts`, inside `describe("upgrade --all", …)`, add this test after `"a failed repair in one project still repairs the others and exits 1"` (which ends at line 349). Reuse the block's own helpers: `twoProjects()` (line 272), `vendored()` (line 290), `upgradeAll()` (line 295) and `fakeTool` (already imported).

```ts
test("a repair that throws in one project still repairs the next and exits 1", () => {
  const { home, a, b } = twoProjects();
  const config = path.join(a, ".crank/config.json");
  // A clone_root left in config.json makes the repair save config.json, which the mode refuses.
  const raw = JSON.parse(fs.readFileSync(config, "utf-8"));
  fs.writeFileSync(config, JSON.stringify({ ...raw, clone_root: "/elsewhere" }, null, 2));
  fs.chmodSync(config, 0o444);
  let run: CliRun;
  try {
    run = upgradeAll(home, fakeTool("bun", 0));
  } finally {
    fs.chmodSync(config, 0o644);
  }
  expect(run.stderr).toContain(`crank-mem: could not repair ${a} (`);
  expect(run.stderr).not.toContain("    at ");
  expect(vendored(b)).toBe(cliVersion());
  expect(run.status).toBe(1);
});
```

Add `type CliRun` to the existing `./helpers.ts` import on line 6 of `tests/setup.test.ts`. It currently reads `import { REPO_ROOT, dashboardFixture, makeCrankHome, runCli, stopDigests } from "./helpers.ts";`. The same `let x: CliRun; try { … } finally { … }` pattern typechecks today in `tests/install-items.test.ts:829-835`.

Why this triggers the bug: `repairSync` line 221 calls `saveConfig` when `"clone_root" in raw`, and writing a 0o444 file throws `EACCES`. `a` is registered before `b`, because `twoProjects` inits `a` first.

**Verify (RED)**: `bun test tests/setup.test.ts -t "repair that throws"` → 1 fail. Either `vendored(b)` is still `"0.0.1"`, or stderr holds a stack trace and not the `could not repair` line.

### Step 2: Catch a throwing repair inside `repairProject`

In `src/cli/upgrade.ts` → `repairProject`, change the `repair` closure so that a throw becomes `"failed"` with a one-line message. Then both callers get it, and the lock's `finally` still releases the lock. The target shape:

```ts
  const repair = (): "ok" | "failed" => {
    try {
      return repairSync(root, crankDir) ? "failed" : "ok";
    } catch (err) {
      console.error(`crank-mem: could not repair ${root} (${errorMessage(err)})`);
      return "failed";
    }
  };
```

Leave the steps after the lock (`refreshCodeFacts`, `removeRetiredFiles`, `sessionTextStep`) unchanged. Each one already catches its own errors, and they still run after a failed repair.

Then update the `refreshCodeFacts` doc comment at lines 155–158 only if it now reads untrue. It says a throw "costs only this step, never the repair's result or a later project of `--all`", which is still true, so most likely leave it.

**Verify (GREEN)**: `bun test tests/setup.test.ts -t "repair that throws"` → 1 pass.
**Verify**: `bun test tests/setup.test.ts` → all pass, 0 fail.

Commit 1.

### Step 3: Write the failing test for a single-project upgrade colliding with a held lock

Add this test to the same `describe("upgrade --all", …)` block, or to a new `describe("upgrade repair lock", …)` placed right after it that reuses the same helpers. If you choose the new block, you have to move or copy `twoProjects` into it, since it is defined inside the first describe. Prefer adding the test inside the existing block.

It models the existing `"a project whose repair lock is held is reported busy and left unchanged"` test (lines 328–340), including its 20 s timeout. `CLI_LOCK_BUDGET_MS` is 5 s.

```ts
test("a single-project upgrade waits for a held repair lock, then reports busy and changes nothing", () => {
  const { home, a } = twoProjects();
  const config = path.join(a, ".crank/config.json");
  const before = fs.readFileSync(config);
  fs.writeFileSync(
    path.join(a, ".crank/repair.lock"),
    JSON.stringify({ pid: process.pid, hostname: os.hostname(), acquiredAt: Date.now() }),
  );
  const run = runCli(a, ["upgrade"], {
    CRANK_HOME: home,
    PATH: `${fakeTool("bun", 0).dir}:${process.env.PATH}`,
  });
  expect(run.stderr).toContain(
    `crank-mem: another crank-mem run is repairing ${a}; run crank-mem upgrade again when it finishes`,
  );
  expect(fs.readFileSync(config)).toEqual(before);
  expect(run.status).toBe(1);
}, 20_000);
```

Also add a test that a plain upgrade output is unchanged and leaves no lock behind:

```ts
test("a single-project upgrade prints no repairing heading and leaves no repair lock", () => {
  const { home, a } = twoProjects();
  const run = runCli(a, ["upgrade"], {
    CRANK_HOME: home,
    PATH: `${fakeTool("bun", 0).dir}:${process.env.PATH}`,
  });
  expect(run.status).toBe(0);
  expect(run.stdout).not.toContain("crank-mem: repairing");
  expect(vendored(a)).toBe(cliVersion());
  expect(fs.existsSync(path.join(a, ".crank/repair.lock"))).toBe(false);
});
```

`runCli` runs `upgrade` under `withoutDaemon` (`tests/helpers.ts`), so no real daemon starts.

**Verify (RED)**: `bun test tests/setup.test.ts -t "single-project upgrade"`. The "waits for a held repair lock" test fails: today plain `upgrade` ignores the lock, rewrites `config.json` and exits 0. The "no repairing heading" test passes already, which is fine because it guards the next step.

### Step 4: Lock every repair; print the heading only for `--all`

In `src/cli/upgrade.ts`:

1. Change `repairProject`'s options from `{ lock: boolean }` to `{ heading: boolean }`. Always run the repair through `withLock(crankDir, CLI_LOCK_BUDGET_MS, …, REPAIR_LOCK_FILE)`. Print `crank-mem: repairing ${root}` inside the lock only when `opts.heading` is true. Remove the `: repair()` branch.
2. `repairAll` calls `repairProject(root, { heading: true })`. Its output stays as it is now, including the `${root}: busy, skipped` line.
3. In `run`, the single-project path calls `repairProject(project.root, { heading: false })`. When the result is `"busy"`, print this to stderr and return 1:

   `crank-mem: another crank-mem run is repairing ${project.root}; run crank-mem upgrade again when it finishes`

   The existing `"failed"` path also returns 1. Return 0 only for `"ok"`. `"missing"` cannot happen here, because `openProject` already found the config, but treat it as 1 if it does.
4. Rewrite the comments that describe the old behaviour:
   - Header comment, lines 40–41: replace `` `--all` repairs every registered project, each under its repair lock. `` with words saying every repair runs under the project's repair lock and `--all` repairs every registered project.
   - `REPAIR_LOCK_FILE` doc, line 97: `/** The lock every repair holds on its project, so two repairs of one project never overlap. */`
   - `repairProject` doc, lines 103–107: it now always locks; the heading is printed only when asked; a lock not won within the CLI budget is `"busy"`.

**Verify (GREEN)**: `bun test tests/setup.test.ts` → all pass, 0 fail, including both new tests and the existing `"a project whose repair lock is held is reported busy and left unchanged"`.
**Verify**: `grep -n "lock: " src/cli/upgrade.ts` → no matches. The old `{ lock: … }` option is gone.

### Step 5: Update CLAUDE.md

In `CLAUDE.md`, make two edits; change nothing else:

- Replace `` the lock `upgrade --all` takes per project `` with `` the lock every `upgrade` takes per project ``.
- Replace `` `upgrade --all`'s per-project repair `` with `` each `upgrade`'s per-project repair ``.

**Verify**: `grep -c "the lock every \`upgrade\` takes per project" CLAUDE.md` → `1`.

Commit 2.

### Step 6: Run every gate

**Verify**:

- `bun run typecheck` → exit 0.
- `bun run format:check` → exit 0. If it fails, run `bun run format`, then re-check `git status`.
- `bun run lint:health` → exit 0.
- `bun test tests/install-items.test.ts tests/import.test.ts tests/init-uninstall.test.ts` → all pass.
- `caffeinate -i bun run test` → 0 fail. If only `tests/tool-lock.test.ts` fails, rerun it alone before calling it a regression; it is a known flake.

## Test plan

New tests in `tests/setup.test.ts`, in `describe("upgrade --all", …)`, all black-box through `runCli`:

1. `"a repair that throws in one project still repairs the next and exits 1"` — the regression for the escaped throw.
2. `"a single-project upgrade waits for a held repair lock, then reports busy and changes nothing"` — the new lock on plain `upgrade`.
3. `"a single-project upgrade prints no repairing heading and leaves no repair lock"` — guards the unchanged plain-upgrade output and the lock release.

Pattern: the existing tests in the same block (lines 302–363), especially `"a project whose repair lock is held…"` for the planted live lock body and the 20 s timeout.

## Done criteria

- [ ] `bun test tests/setup.test.ts` passes, with the 3 new tests present
- [ ] `bun run typecheck`, `bun run format:check` and `bun run lint:health` exit 0
- [ ] `caffeinate -i bun run test` reports 0 fail
- [ ] `grep -n "lock: false\|lock: true" src/cli/upgrade.ts` returns nothing
- [ ] `grep -n "upgrade --all\` takes per project" CLAUDE.md` returns nothing
- [ ] `git status` shows only `src/cli/upgrade.ts`, `tests/setup.test.ts`, `CLAUDE.md` (and `plans/README.md`) modified
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back if:

- The step 1 test does not fail before step 2. The throw path may already be caught; report what `run.stderr` and `vendored(b)` show.
- You find a caller of `repairProject` other than `run` and `repairAll` (`grep -rn repairProject src scripts tests`).
- Any existing test that asserts plain `upgrade` output starts failing because of the lock, for example by timing out at 5 s. That means a test leaves a `repair.lock` or runs two upgrades at once. Report the test name rather than raising the budget.
- The fix appears to need a change to `src/hooks/lib/lock.ts`.
- The step 1 test cannot make `saveConfig` throw because the test runs as root (`process.getuid?.() === 0`). Report it; do not switch to a different trigger without saying so.

## Maintenance notes

- Every repair now takes `.crank/repair.lock`. A plain `upgrade` that runs while the daemon's `--all` holds the lock on the same project waits up to `CLI_LOCK_BUDGET_MS` (5 s), then exits 1 with the "another crank-mem run is repairing" line. If repairs routinely run longer than 5 s, users will hit this; consider a longer budget for the single-project path then.
- In a `.crank/` the user cannot write, the lock is never won, so plain `upgrade` now reports "busy" rather than failing at its first write. The message is slightly misleading in that rare case.
- **Deferred:** `withLock`'s steal-by-rename (`src/hooks/lib/lock.ts` → `trySteal`) can hand one stale lock to two stealers. The project fixed this for `tool.lock` with `stealIfBody` and a `.steal` marker (`src/cli/tool-install.ts`; project memory #388 records the 5-of-10 race). The repair lock still has the weaker steal. Port it as its own plan, with a stampede test like the one in `tests/tool-lock.test.ts`.
- Reviewers should check that the closure's catch covers only `repairSync`, and that the guarded steps after the lock still run for a failed project.
