# 0021 — Changed-since is a git diff from an anchor's commit, not mtime

Date: 2026-11-29. Status: accepted.

## Context

The citation check marks a cited file modified when its mtime is later than the latest date in the
bullet, or than the last consolidation (`src/hooks/lib/citations.ts` → `resolveIn`). Every fresh
clone, and every other user's checkout, gives each file a new mtime, so each citation there reads
as modified. Observations store a bare path with no point in history to compare against.

## Decision

Each digest records its session's HEAD commit. Each bullet records the commit it was last checked
at, inline beside its date (for example `(2026-11-24 @3f9a2c1)`), so every checkout of a committed
cerebrum has it. "Changed since" means git shows a change to the path between that commit and
HEAD, following renames, plus a working-tree diff for uncommitted edits. File mtime retires from
the check.

## Consequences

- A project that is not a git repo has no changed-since check.
- The check runs git, so hooks either run it within their time budget or read a result the daemon
  or CLI stored.
