# Plan 007: Keep a project's `.env` and `bunfig.toml` out of crank-mem's bun processes

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**: `git diff --stat f3a2e77..HEAD -- bin/crank-mem src/hooks/bunfig.toml src/cli/settings.ts src/hooks/lib/spool.ts tests/settings.test.ts tests/release.test.ts docs/adr/0002-codex-trust-model.md`
> If any in-scope file changed since this plan was written, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition. Plan 006 is expected to have changed
> `src/cli/settings.ts` (it adds `isEmittedHookCommand`); that is not drift.

## Status

- **Priority**: P1
- **Effort**: M
- **Risk**: MED
- **Depends on**: plans/006-trust-only-crank-written-codex-hooks.md
- **Category**: security
- **Planned at**: commit `f3a2e77`, 2026-12-16

## Why this matters

When bun runs a file (`bun /abs/path/file.ts`), it reads the **current working
directory's** `bunfig.toml` (and runs any `preload` script it names) and loads the
working directory's `.env` into `process.env`. crank-mem's hooks and CLI run with
the project as the working directory, so a project's `.env` reaches every hook, the
CLI and — because spawned children inherit `process.env` — the per-user daemon. A
project `.env` can therefore set `CRANK_RELEASE_URL` (where `self-update` downloads
releases from), `CRANK_HOME` or `CRANK_DASHBOARD_DIR`, and a `bunfig.toml` preload
runs the repo's code inside every hook and every pre-approved `crank-mem search|get|…`
call an agent makes. The code already intends to prevent this:
`src/hooks/lib/spool.ts` starts the daemon with `cwd` set to the tool root "so bun
never loads a project's .env" — but the daemon inherits the hook's already-loaded
env, so that guard does nothing. After this plan, every bun process crank-mem starts
passes `--no-env-file` and `--config=<a crank-mem-owned empty bunfig.toml>`.

Probe facts recorded on the planning machine (bun 1.4.5, macOS), in a scratch dir
`repo/` holding `bunfig.toml` (`preload = ["./pre.ts"]`, where `pre.ts` prints
`PRELOAD RAN`) and `.env` (`PROBE_VAR=from-dotenv`), running a tool file elsewhere
that prints `process.env.PROBE_VAR`:

| Command run from `repo/` | Output |
|---|---|
| `bun /abs/tool/main.ts` | `PRELOAD RAN`, then `main from-dotenv` |
| `bun --no-env-file /abs/tool/main.ts` | `PRELOAD RAN`, then `main undefined` |
| `bun --no-env-file --config=/abs/tool/bunfig.toml /abs/tool/main.ts` (empty file) | `main undefined` only |
| `bun --no-env-file --config=.crank/hooks/bunfig.toml .crank/hooks/main.ts` (relative, empty file) | `main undefined` only |
| `bun --no-env-file -c .crank/hooks/bunfig.toml .crank/hooks/main.ts` (**short flag, space-separated**) | `PRELOAD RAN` — the short form did NOT take the config; use `--config=` |
| `bun --no-env-file --config=/abs/tool/nope.toml /abs/tool/main.ts` (missing file) | `ENOENT … while reading config`, **exit 1** |
| a bun process spawning `sh -c 'echo $PROBE_VAR'` with `cwd: /tmp` | `child sees from-dotenv` (children inherit .env values) |
| `node /abs/tool/main.ts` (node 26.15) | `main undefined` — node loads no `.env` and reads no `bunfig.toml` |

## Current state

Files and roles:

- `bin/crank-mem` — the shell launcher every CLI run, the daemon, its jobs, `self-update`'s `upgrade --all` and `install.sh`'s `self-install` go through.
- `src/cli/settings.ts` — builds the hook command strings written into `.claude/settings*.json` and `.codex/hooks.json`, and recognises old forms.
- `src/hooks/lib/spool.ts` — `ensureDaemon` starts the daemon from a hook.
- `src/cli/vendor.ts` — copies `src/hooks/` (every file whose name does not start with `.`) into `<project>/.crank/hooks/`; **read only, no edit needed**.
- `scripts/pack-release.ts` — ships every git-tracked file under its `SHIPPED` paths; a tracked `src/hooks/bunfig.toml` ships with no edit.

The launcher, `bin/crank-mem:7-12`:

```sh
DIR=$(CDPATH= cd -- "$(dirname -- "$(readlink -f "$0" 2>/dev/null || echo "$0")")" && pwd)
CLI="$DIR/../src/cli/main.ts"

if command -v bun >/dev/null 2>&1; then
  exec bun "$CLI" "$@"
fi
```

The hook command builder, `src/cli/settings.ts:42-72`:

```ts
function commandParts(
  runtime: CrankConfig["runtime"],
  script: string,
  agent: Agent,
): { runner: string; p: string } {
  const runner = runtime === "bun" ? "bun" : "node --disable-warning=ExperimentalWarning";
  // Claude expands $CLAUDE_PROJECT_DIR; Codex runs hooks with the project cwd.
  const p =
    agent === "claude" ? `"$CLAUDE_PROJECT_DIR"/.crank/hooks/${script}` : `.crank/hooks/${script}`;
  return { runner, p };
}

export function hookCommand(runtime: CrankConfig["runtime"], script: string, agent: Agent): string {
  const { runner, p } = commandParts(runtime, script, agent);
  // A committed settings file outlives .crank/ in clean checkouts and
  // worktrees; without the script the hook exits 0 instead of failing.
  return `[ ! -f ${p} ] || ${runner} ${p}`;
}

/** Every command form crank-mem has emitted for a script: the unguarded form
 * older releases wrote and the guarded form, for both runtimes and both agents. */
function commandForms(script: string): Set<string> {
  const forms = new Set<string>();
  for (const runtime of ["bun", "node"] as const) {
    for (const agent of ["claude", "codex"] as const) {
      const { runner, p } = commandParts(runtime, script, agent);
      forms.add(`${runner} ${p}`).add(hookCommand(runtime, script, agent));
    }
  }
  return forms;
}
```

`hookScript` (`src/cli/settings.ts:125-131`) reads the script name after the
**first** `.crank/hooks/` in a command; in the guarded form the first occurrence
is the `[ ! -f …script ]` test, so keep the script guard first in the new form.
`mergeHooksIntoFile` (`:141-173`) replaces a group only when every handler is in
`commandForms(script)`; a group with any other command counts as user-edited and
stays as written. So the old forms must stay in `commandForms`, or `upgrade` would
leave every existing install on the old command.

The daemon start, `src/hooks/lib/spool.ts:160-177`:

```ts
/**
 * Start the daemon of the recorded tool root (`clone_root`: a clone or an
 * installed copy's `current`) unless one is alive. Detached with stdio
 * ignored, so the hook returns at once and nothing reaches its stdout; cwd is
 * that root so bun never loads a project's .env. Never throws.
 */
export function ensureDaemon(config: Pick<CrankConfig, "clone_root">): void {
  try {
    if (!config.clone_root || daemonAlive()) return;
    const bin = path.join(config.clone_root, "bin", "crank-mem");
    if (!fs.existsSync(bin)) return;
    const child = spawn(bin, ["daemon"], {
      cwd: config.clone_root,
      detached: true,
      stdio: "ignore",
    });
```

Every other process start that can run bun goes through the launcher:
`src/daemon/daemon.ts:350` (`spawn(path.join(root, "bin", "crank-mem"), argv, …)`),
`src/cli/self-update.ts:26`, `src/cli/self-uninstall.ts:104`, `install.sh:113-115`.
`src/cli/init.ts:28` runs `bun --version` (harmless), and `src/cli/setup.ts:40`
runs `bun install` with `cwd` in the dashboard package (not a project) — leave both.

The repo root already has a `bunfig.toml` holding only a `[test]` section (test
preload); do **not** point `--config` at it — use the new empty file below.

Why a file under `src/hooks/`: hook commands run `bun <project>/.crank/hooks/<x>.ts`
and contain no path to the tool root, so the config file must exist inside every
project. `vendorHooks` (`src/cli/vendor.ts:9-19`) already copies every non-dot file
of `src/hooks/` into `.crank/hooks/`, the commit-mode `.crank/.gitignore` allowlist
(`src/cli/settings.ts:345`, `"/*\n!/.gitignore\n!/config.json\n!/journal.md\n!/hooks/\n"`)
already tracks `hooks/`, and `vendoredHooksCurrent` (`vendor.ts:26-39`) compares
every regular file, so a stale copy without the file reads as drift and `upgrade`
re-vendors. The launcher can point at the same file in the tool root
(`$DIR/../src/hooks/bunfig.toml`).

Missing config file = bun exits 1, which would break the "hooks always exit 0" rule
(CLAUDE.md: "Hooks are advisory-only: every path exits 0"). So the hook command
guards on the config file as well as the script.

Codex: changing the command string changes each handler's `trusted_hash`
(`src/cli/codex-trust.ts`, ADR 0002). With `codex: "trust"`, `upgrade` sees the
hashes as stale and rewrites them (no code change needed). With `codex: "review"`,
Codex shows its hooks review once after the upgrade. Plan 006 makes trust exact-form
only via `commandForms`, so the new form must be in `commandForms`.

Conventions: comments keep only a current constraint, in active voice and plain
words (exemplar: the `withLock` comments in `src/hooks/lib/lock.ts`). Hooks under
`src/hooks/` import only `node:` modules (`tests/hooks-imports.test.ts`); this plan
adds no import there.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Typecheck | `bun run typecheck` | exit 0 |
| Format | `bun run format` then `bun run format:check` | exit 0 |
| Lint | `bun run lint:health` | exit 0 (warnings are normal) |
| One test file | `bun test tests/settings.test.ts` | all pass |
| Full suite | `caffeinate -i bun run test` | 0 fail (baseline at f3a2e77: 1,382 + 50 pass) |

Tests need `crank-mem setup` run once on the machine. `tests/tool-lock.test.ts`
fails now and then under the parallel lane; rerun it alone before reading it as a
regression.

## Scope

**In scope** (the only files you should modify):
- `bin/crank-mem`
- `src/hooks/bunfig.toml` (create; empty)
- `src/cli/settings.ts`
- `src/hooks/lib/spool.ts` (the `ensureDaemon` doc comment only)
- `tests/settings.test.ts`
- `tests/release.test.ts` (add one path to the tarball list)
- `docs/adr/0002-codex-trust-model.md` (one dated amendment line)

**Out of scope** (do NOT touch):
- The node runtime forms — node loads no `.env` and reads no `bunfig.toml` (probe above); keep `node --disable-warning=ExperimentalWarning` exactly.
- `src/cli/codex-trust.ts` and `src/cli/install-agents.ts` — `upgrade` already recomputes stale hashes.
- `src/cli/setup.ts`, `src/cli/init.ts` bun calls — not run in a project or harmless.
- `.github/workflows/release.yml` smoke test — it pipes into `bun .crank/hooks/session-start.ts` directly; leave it.
- The repo-root `bunfig.toml`.
- `tests/helpers.ts` `runHook`/`runCli` — they spawn bun directly by design.

## Git workflow

- Branch: `advisor/007-isolate-crank-mem-from-project-dotenv`
- Conventional Commits explaining why; security fix, so a body is required. Suggested: `fix(hooks): keep a project's .env and bunfig.toml out of crank-mem` with a body naming the env vars a project could set and the preload.
- Do NOT push or open a PR.

## Steps

### Step 1: Re-run the probe on this machine

Run exactly this (scratch dir only; never inside the repo):

```sh
D=$(mktemp -d); mkdir -p "$D/repo/.crank/hooks" "$D/tool"
printf 'preload = ["./pre.ts"]\n' > "$D/repo/bunfig.toml"
echo 'console.log("PRELOAD RAN")' > "$D/repo/pre.ts"
echo 'PROBE_VAR=from-dotenv' > "$D/repo/.env"
echo 'console.log("main", process.env.PROBE_VAR)' > "$D/repo/.crank/hooks/main.ts"
: > "$D/repo/.crank/hooks/bunfig.toml"
cd "$D/repo" && sh -c '[ ! -f .crank/hooks/main.ts ] || [ ! -f .crank/hooks/bunfig.toml ] || bun --no-env-file --config=.crank/hooks/bunfig.toml .crank/hooks/main.ts'; echo "exit $?"
rm .crank/hooks/bunfig.toml && sh -c '[ ! -f .crank/hooks/main.ts ] || [ ! -f .crank/hooks/bunfig.toml ] || bun --no-env-file --config=.crank/hooks/bunfig.toml .crank/hooks/main.ts'; echo "exit $?"
cd / && rm -rf "$D"
```

**Verify**: the first run prints `main undefined` then `exit 0` (no `PRELOAD RAN`); the second prints only `exit 0`.

### Step 2: Add the empty config file

Create `src/hooks/bunfig.toml` with no content (zero bytes). Add it to git
(`git add src/hooks/bunfig.toml`) — `pack-release.ts` ships only tracked files.

**Verify**: `test -f src/hooks/bunfig.toml && wc -c < src/hooks/bunfig.toml` → `0`; `bun test tests/hooks-imports.test.ts` → pass.

### Step 3: Launcher flags

In `bin/crank-mem`, change line 11 to:

```sh
  exec bun --no-env-file --config="$DIR/../src/hooks/bunfig.toml" "$CLI" "$@"
```

Leave the node branch unchanged.

**Verify**: from a scratch dir holding the probe's `bunfig.toml`/`pre.ts`, run `<repo>/bin/crank-mem --version` → prints the version only, no `PRELOAD RAN`, exit 0.

### Step 4: Hook command forms

In `src/cli/settings.ts`:

1. Split the runner so the old bun runner stays available for `commandForms`:
   - `commandParts` keeps returning `{ runner, p }` where `runner` is the **old** runner (`"bun"` or the node runner) — so `${runner} ${p}` is still the old unguarded form.
   - Add the config path: `const c = agent === "claude" ? `"$CLAUDE_PROJECT_DIR"/.crank/hooks/bunfig.toml` : `.crank/hooks/bunfig.toml``. Return it as a third field, or compute it beside `p` — your choice, but build it from the same prefix as `p` (one expression for the `.crank/hooks/` prefix, used for both), not a second hand-typed prefix.
2. `hookCommand`:
   - node: unchanged — `` `[ ! -f ${p} ] || ${runner} ${p}` ``.
   - bun: `` `[ ! -f ${p} ] || [ ! -f ${c} ] || bun --no-env-file --config=${c} ${p}` ``.
   Rewrite the comment above the return so it states both constraints: a committed settings file outlives `.crank/` (so a missing script exits 0), and bun exits 1 on a missing `--config` file (so a missing config also exits 0).
3. `commandForms(script)`: for each runtime and agent, add the old unguarded form `${runner} ${p}`, the old guarded form `[ ! -f ${p} ] || ${runner} ${p}`, and the current `hookCommand(...)`. Update its doc comment: "Every command form crank-mem has emitted for a script: the unguarded form, the guarded form, and the guarded form with bun's env and config flags, for both runtimes and both agents."

**Verify**: `bun run typecheck` → exit 0; `bun test tests/settings.test.ts` → the existing tests pass, including `"re-merge replaces bare and guarded crank commands without duplicating"` (lines 61-77) — **except** its final assertion expects the merged command to equal the old guarded string; update that one expectation to `crankHooks("bun", "codex").SessionStart![0]!.hooks[0]!.command` (the old forms on lines 62-63 stay as inputs — they prove old forms are still replaced). Also `"each event is wired…"` lines 56-58 asserts the node codex form — it must pass unchanged.

### Step 5: Correct the ensureDaemon comment

In `src/hooks/lib/spool.ts:160-165`, the clause "cwd is that root so bun never loads a project's .env" is no longer the reason (the launcher's `--no-env-file` is). Change it to state the remaining reason plainly, e.g. "cwd is that root, so the daemon holds no project directory open." Do not change the code.

**Verify**: `git diff -- src/hooks/lib/spool.ts` → only comment lines changed.

### Step 6: Tests

In `tests/settings.test.ts`, inside `describe("wired commands", …)` (lines 138-159), using `runWired` (lines 126-136) and the pattern of `"still run the vendored hook when it is present"` (lines 152-158):

1. **"a project's .env and bunfig preload do not reach a bun hook"** — `const root = makeCrankProject({ "app.ts": "export const app = 1;\n" }); vendorHooks(path.join(root, ".crank"));`. Precondition: `expect(process.env.CRANK_DEBUG).toBeUndefined()`.
   - Control: run the Claude bun SessionStart command with `runWired` but pass `CRANK_DEBUG: "1"` in the env (extend `runWired` with an optional `env` argument merged into `childEnv`); expect `fs.existsSync(path.join(root, ".crank/debug.log"))` to be `true`, then delete that file. (If the control fails, STOP: the observable is wrong, not the fix.)
   - Write `<root>/.env` = `CRANK_DEBUG=1\n`, `<root>/bunfig.toml` = `preload = ["./pre.ts"]\n`, `<root>/pre.ts` = a line that writes `<root>/preloaded` with `require("node:fs").writeFileSync(...)`.
   - Run the same command without `CRANK_DEBUG`; expect `hookContext(run)` to contain `"project memory"`, `.crank/debug.log` not to exist, and `<root>/preloaded` not to exist.
   - Repeat the last run for the Codex bun SessionStart command (cwd is `root` already).
2. **"a bun hook exits 0 with empty stdout when the vendored bunfig.toml is missing"** — vendor, delete `<root>/.crank/hooks/bunfig.toml`, run every bun command from `crankHooks("bun", agent)` for both agents; expect status 0 and stdout `""`.
3. **"the launcher ignores the working directory's .env and bunfig"** — make a temp dir with the `bunfig.toml`/`pre.ts` marker pair; `spawnSync(path.join(REPO_ROOT, "bin/crank-mem"), ["--version"], { cwd: dir, encoding: "utf-8", env: childEnv() })`; expect status 0 and `<dir>/preloaded` not to exist. (`REPO_ROOT` is exported by `tests/helpers.ts`; add it to the import.)

In `tests/release.test.ts`, add `"src/hooks/bunfig.toml"` to the list of required tarball entries (lines 56-64).

**Verify**: `bun test tests/settings.test.ts tests/release.test.ts` → all pass, including the 3 new tests.

### Step 7: ADR amendment and full gates

Add one line under the "Amended …" lines at the top of `docs/adr/0002-codex-trust-model.md`:
`Amended <date>: bun hook commands now pass --no-env-file --config=.crank/hooks/bunfig.toml, so every trusted_hash changes once; upgrade rewrites them under --codex-trust write, and Codex asks for one review otherwise.`

**Verify**:
- `bun run format` then `bun run format:check` → exit 0
- `bun run typecheck` → exit 0
- `bun run lint:health` → exit 0
- `caffeinate -i bun run test` → 0 fail. Expect the Codex hash tests in `tests/cli-commands.test.ts` ("0 of 3 hashes current…", "3 of 3…") and `tests/codex-trust.test.ts` to pass unchanged: they compute hashes through `crankTrust`, not literals. If one pins a literal hash or literal bun command, update only that literal to the new form.

## Test plan

- 3 new tests in `tests/settings.test.ts` (`.env`/preload kept out of bun hooks for both agents; missing config exits 0; launcher ignores cwd config).
- 1 new tarball entry assertion in `tests/release.test.ts`.
- Existing coverage that must stay green: `"exit 0 with empty stdout when .crank/hooks is missing"` (runs every form of both runtimes), `"re-merge replaces bare and guarded crank commands…"` (old forms still replaced), plan 006's `isEmittedHookCommand` tests, `tests/install-items.test.ts`, `tests/init-uninstall.test.ts`.

## Done criteria

- [ ] `bun run typecheck`, `bun run format:check`, `bun run lint:health` exit 0
- [ ] `caffeinate -i bun run test` exits 0; the 3 new tests pass
- [ ] `git ls-files src/hooks/bunfig.toml` prints the path
- [ ] `grep -n "no-env-file" bin/crank-mem src/cli/settings.ts` shows both sites
- [ ] `grep -n "never loads a project's .env" src/hooks/lib/spool.ts` returns nothing
- [ ] `git status --short` lists only in-scope files
- [ ] `plans/README.md` status row for 007 updated

## STOP conditions

Stop and report back (do not improvise) if:

- Step 1's probe does not give the expected output (bun's flags behave differently on this bun version).
- The control in test 1 does not create `.crank/debug.log` — pick no other observable on your own.
- `hookScript` no longer returns the right script for the new form (any merge test duplicates a group).
- Plan 006 has not landed (`grep -n isEmittedHookCommand src/cli/settings.ts` is empty).
- Fixing a failing test seems to need a change in `src/cli/codex-trust.ts`, `src/cli/install-agents.ts` or `tests/helpers.ts`.

## Maintenance notes

- A daemon already running when this lands keeps the env it inherited until it exits (idle exit); nothing to migrate.
- Every new way of starting bun must go through `bin/crank-mem` or carry the same two flags; reviewers should grep for `spawn("bun"` / `spawnSync("bun"` in new code.
- `commandForms` now holds three generations of bun forms. When a future release drops recognition of the oldest forms, it must first make sure `upgrade` has rewritten them in every registered project.
- Deferred: whether `bun install` in `src/cli/setup.ts` should also pass `--no-env-file` (it runs in the dashboard package, not a project).
