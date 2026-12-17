# 0030 — Bun runs crank-mem with `--no-env-file --config=/dev/null`, not a vendored bunfig.toml (probe-verified)

Date: 2026-12-17. Status: accepted. Amends the bun command form in ADR 0002.

## Context

Bun reads the working directory's `.env` and `bunfig.toml` when it runs a file, and
`.env` values reach every child it spawns. crank-mem's hooks and CLI run with the
project as the working directory, so a project's `.env` could set `CRANK_RELEASE_URL`,
`CRANK_HOME` or `CRANK_DASHBOARD_DIR` for the hooks, the CLI and the per-user daemon,
and a `bunfig.toml` `preload` ran the repo's code inside every hook and every
pre-approved `crank-mem` call.

## Versions

- bun 1.4.5, macOS (Darwin 27.2.0).

## Method

A scratch directory holding `.env` (`PROBE_ENV=from-dotenv`), a `bunfig.toml` with
`preload = ["./pre.ts"]`, a `pre.ts` that prints `PRELOAD RAN`, an `x.ts` that prints
`PROBE_ENV`, and a `c.ts` that prints `PROBE_ENV` from a spawned `sh`. From that directory:

```sh
bun x.ts
bun --no-env-file --config=/dev/null x.ts
bun --no-env-file --config=./nope.toml x.ts
bun c.ts
bun --no-env-file --config=/dev/null c.ts
```

## Findings

1. `bun x.ts` runs the preload and reads `PROBE_ENV=from-dotenv`.
2. `--no-env-file --config=/dev/null` runs no preload and leaves `PROBE_ENV` unset.
3. A `--config` file that does not exist makes bun print `ENOENT … while reading config`
   and exit 1, before the script runs.
4. A child of `bun c.ts` inherits `PROBE_ENV`; a child under the two flags does not.

## Decision

The launcher (`bin/crank-mem`) and every bun hook command (`src/cli/settings.ts` →
`hookCommand`) pass `--no-env-file --config=/dev/null`. The hook form is
`[ ! -f <script> ] || bun --no-env-file --config=/dev/null <script>`. Node loads neither
file, so its forms are unchanged.

Rejected: a vendored empty `.crank/hooks/bunfig.toml` passed as `--config`, with the hook
command guarded on that file (commit `68b4202`, replaced by `bae2070` before any release).
A committed settings file can carry the new command into a checkout whose
`.crank/hooks/` came from an older crank-mem: outside commit mode `.crank/` is
git-ignored and each checkout vendors its own hooks, so a teammate who pulled had no
`bunfig.toml`. Without the guard every hook exits 1 (finding 3), which hooks must never
do; with it every hook exited 0 silently until that teammate ran `upgrade`. `/dev/null`
is in every checkout and needs no vendored file.

## Consequences

- Every bun `trusted_hash` changes once; `upgrade` rewrites them under
  `--codex-trust write`, and otherwise Codex asks for one hooks review (ADR 0002).
- `commandForms` keeps the unguarded and the guarded form without the flags, so
  `upgrade` still recognises and replaces them. The `bunfig.toml` form never shipped and
  is not recognised.
- The command needs a POSIX `/dev/null`, which the `[ ! -f … ]` guard already assumes.
- `tests/settings.test.ts` → "a project's .env and bunfig preload do not reach a bun hook"
  and "the launcher ignores the working directory's .env and bunfig" pin the behavior.

To re-probe on a new bun, rerun the method; a change to finding 2 or 3 reopens this ADR.
