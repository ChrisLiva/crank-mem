# 0002 — Codex hooks trust model (probe-verified)

Date: 2026-07-16. Status: accepted. Codex 0.144.5 (codex-rs rust-v0.144.5).
Amended 2026-07-19 against rust-v0.144.6 source (byte-identical to 0.144.5 in
`hooks/`, `config/`, `features/`): the original `[features]` finding and two
hash-formula key names were wrong; corrected below, and `codex-trust.ts`
fixed to match.
Amended 2026-11-18: crank-mem no longer writes the `[features]` snippet and `upgrade` removes the old one; see Findings item 1.
Amended 2026-11-07: `uninstall --restore` no longer replays `~/.codex/config.toml`; see Decision.
Amended 2026-12-17: crank-mem writes trust only for a handler whose command is exactly a form it emits for a script it wires, and leaves all other trust alone, including approvals the user gives in Codex for a handler that mentions `.crank/hooks/`; see Decision.
Amended 2026-12-17: bun hook commands now pass --no-env-file --config=.crank/hooks/bunfig.toml, so every trusted_hash changes once; upgrade rewrites them under --codex-trust write, and Codex asks for one review otherwise.

## Findings

Project-layer `.codex/` config loads only when the project dir is trusted:
`[projects."<dir>"] trust_level = "trusted"` in `$CODEX_HOME/config.toml`
(Codex's own first-use flow adds it; the lookup key may also be the project
or repo root, not only the exact dir). Hooks additionally require:

1. ~~`[features] hooks = true`~~ **Correction:** the `hooks` feature is
   `Stage::Stable` and `default_enabled: true` (`features/src/lib.rs`) in
   both 0.144.5 and 0.144.6 — no opt-in is required. Crank's
   `[features]` snippet in project `.codex/config.toml` is redundant on
   these versions (kept as a harmless belt-and-suspenders; `features` is
   not on the project-layer config denylist, so the project file can
   toggle it either way once trusted).
   **Amended 2026-11-18:** the snippet was not harmless. Codex 0.169.0
   fails to load a config with two `[features]` tables (`duplicate key`),
   which the snippet causes beside a user's own `[features]` table, and an
   explicit `[features] hooks = false` turns hooks off (`codex features
   list` shows `hooks stable false`). So crank-mem no longer writes the
   snippet, and `upgrade` removes the old one. Method:
   `CODEX_HOME=<tmp> codex features list` over each config. Version floor:
   the `hooks` feature is `default_enabled: true` from 0.144.5 (the
   2026-07-19 amendment above), so a Codex older than 0.144.5 needs
   `[features] hooks = true` added by hand.
2. Per-hook trust in the USER config.toml (only the user/session layers can
   supply trust — `hooks/src/config_rules.rs`):
   `[hooks.state."<abs hooks.json path>:<event_key>:<group_idx>:<handler_idx>"]
   trusted_hash = "sha256:<hex>"` — granted interactively via Codex's startup
   hooks review, or bypassed with `--dangerously-bypass-hook-trust`.

   `<event_key>` is the **snake_case** label — `session_start`,
   `post_tool_use` — the same `hook_event_key_label` spelling the hash uses,
   not the PascalCase event name from hooks.json. Amended 2026-08-09: this was
   recorded as `<event_key>` and read as PascalCase for two releases, so
   crank wrote keys Codex never looked up and the feature never once skipped
   the interactive review. Live evidence in `~/.codex/config.toml`: brew-pg
   carries both `.../hooks.json:session_start:0:0` (written by Codex's own
   review) and `.../hooks.json:SessionStart:0:0` (written by crank) with an
   **identical** `trusted_hash`, and the same pair for `post_tool_use` /
   `PostToolUse`. Fixed in `codex-trust.ts`, which now keys on
   `eventLabel(event)` and strips the stale PascalCase orphans it left behind
   — never a snake_case key, which may be Codex's own.

### Hash formula

(sources: `hooks/src/engine/discovery.rs` `command_hook_hash`,
`config/src/fingerprint.rs` `version_for_toml`)

sha256 of the compact, canonical (recursively key-sorted) JSON serialization
of the TOML value of the normalized identity, using the serde **wire** names:

```
{ event_name: <snake_case label>, matcher,
  hooks: [{ type: "command", command, timeout: <given|600, min 1>,
            async: false, statusMessage }] }
```

Absent optionals (`matcher`, `statusMessage`, `commandWindows`) are omitted
entirely — codex's TOML round-trip drops `None` fields, never serializing
null. Normalized handler always drops `command_windows`. Formatted
`sha256:<lowercase hex>`. (The original ADR recorded the Rust field names
`timeout_sec`/`status_message`; the hashed keys are the serde renames
`timeout`/`statusMessage` — `config/src/hook_config.rs`. `codex-trust.ts`
inherited the wrong key and produced hashes codex would treat as stale;
fixed 2026-07-19 with vectors pinned in `tests/codex-trust.test.ts`.)

## Decision

Default: print instructions ("open codex once, accept the hooks review").
`init --codex-trust write` opts into computing and writing `trusted_hash`
entries to `~/.codex/config.toml`, and `upgrade` recomputes hashes. init and
upgrade copy `~/.codex/config.toml` into their backups, but `uninstall
--restore` never replays it: restoring a user-wide file from one project
clobbers the trust entries other projects wrote since. `uninstall` removes
exactly crank-mem's entries. `upgrade` writes a
`trusted_hash` only for a handler whose command crank-mem emitted, so a handler
that merely mentions `.crank/hooks/` still goes through Codex's review. `init` and
`upgrade` never delete trust for such a handler, because Codex writes the user's own approval
of an edited hook under the same key; `uninstall` removes those keys with the rest.
