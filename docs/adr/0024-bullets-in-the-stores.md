# 0024 — Bullets live in the stores, not in markdown files

Date: 2026-12-02. Status: accepted. Amends 0021 and 0023.

## Context

The cerebrum is `.crank/cerebrum.md` and user preferences are `<crank home>/preferences.md`.
Keeping bullets in text needs a byte-exact compare-and-swap, a backup per write, an archive
file, an inline stamp and a links line, and a bullet has no id or history of its own.

## Decision

Project bullets are rows in the project's `memory.db`. User preferences are rows in a per-user
store under the crank home. No crank-mem code reads or writes either markdown file; `upgrade`
imports them and deletes them. Consolidation alone changes bullets. The injections read them from
the stores, and agents reach the rest through `crank-mem search` and `crank-mem get`.

## Considered options

- **A generated `cerebrum.md` in commit mode, re-imported after a pull**: rejected because a
  two-way sync between rows and a file keeps the conflict handling this change removes.
- **The file stays the source in commit mode**: rejected because it keeps two storage paths.

## Consequences

- Commit mode no longer shares the cerebrum with teammates; it tracks `config.json` and the
  hooks.
- Restoring a `memory.db` snapshot also restores the cerebrum of that day.
- Nobody edits a bullet by hand, and the audit skill, which rewrote the file, is retired.
- A teammate who pulls the commit that deletes `.crank/cerebrum.md` before running `upgrade` finds no
  file; `upgrade` then recovers it from git history when the store holds no bullet row, and
  consolidation waits while the project's `cerebrum.md` is still unimported and holds back
  preference edits while `preferences.md` is.
