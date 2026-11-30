# 0022 — Anchors are immutable; renames resolve through a rename table

Date: 2026-11-29. Status: accepted.

## Context

Observations store bare repo-relative paths, and file history matches them exactly
(`src/hooks/lib/memory-read.ts` → `fileHistory`), so a rename orphans a file's history. Nothing
re-checks stored paths, and symbols are stored only as free text.

## Decision

An anchor keeps the path, symbol and commit it was captured with, and nothing rewrites it. The
daemon's graph job records git's renames, from the oldest anchor commit to HEAD, in a `code.db`
rename table, and every lookup by path goes through it in both directions. A symbol whose name is
gone after following its file is marked unresolved, with no heuristic match.

## Considered options

- **Rewrite anchors in place on rename**: rejected because it loses where an anchor came from and
  races between checkouts, while an append-only store is what several users or a host can merge
  without conflicts.
- **Heuristic symbol matching** (same file, similar range or body): rejected because a wrong match
  is worse than an honest "unresolved".

## Consequences

- Each lookup by path costs a join through the rename table.
- A rename git doesn't detect, such as a large rewrite, leaves the anchor at its old path.

Amended 2026-11-30: a fill with no reachable anchor records no head, only `renames.tried`, so the
first fill after a digest lands and HEAD moves covers from the oldest anchor. A digest that lands
after an anchored fill, with a head older than that fill's base, is not back-filled: closing that
gap needs a `memory.db` read on every session start and sweep, which was not worth it.
