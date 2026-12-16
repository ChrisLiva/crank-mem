# 0027 — The subagent brief ships behind a half holdout; the other five replayed pushes stay off

Date: 2026-12-15. Status: accepted.

## Context

`scripts/push-replay.ts` replayed 63 Claude Code sessions of this project (562 agents, about
18,200 tool calls, 2026-11-14 to 2026-12-15) and fired six proactive pushes where their hooks
would have fired: memory on a failed check's files, memory on an edited symbol, a subagent brief,
co-change partners on an edit, a prompt push over the working set, and memory on a grepped
symbol. Its keep rule, fixed in the script's `KEEP` before the first reading (the near-lift check
was added after it): at least 20 fires, items leading to a file the agent touches next at 2× a
random pick and 1× a pick from the memory on the files at hand, p95 at most 1,024 bytes and
150 ms, and at least half judged useful by the model (`askClaude`, haiku).

No push passed on the first run. The two closest were retuned and judged over every firing:

| Push | Fires | Useful | Misleading | Lift over random | p95 |
|---|---|---|---|---|---|
| Brief, before | 323 | 38 of 80 sampled | 10 of 80 | 1.73 | 181 ms |
| Brief, prose files skipped | 302 | 172 of 302 (57%) | 14 of 302 | 1.88 | 11 ms |
| Grep memory | 444 | 197 of 444 (44%) | 12 of 444 | 2.31 | 0.2 ms |
| Grep memory, bugfix and discovery only | 293 | 130 of 293 (44%) | 7 of 293 | 2.31 | 0.2 ms |

The failure, edit-memory, co-change and prompt pushes judged 7, 0, 2 and 6 of 40 useful (edit
memory fired twice).

## Decision

- **The brief ships as `src/hooks/pre-agent.ts`**, PreToolUse on Claude's `Agent` tool, through
  `updatedInput` (ADR 0026). It misses only the 2× lift over random, by 0.12, and the user
  accepted that shortfall. The lift is a weak test of this push: a subagent touches many files in
  its first 40 calls, so a random note often names one of them, and the replay cannot see the
  brief's own value, which is timing, since a subagent reads a file's history only when it opens
  the file.
- **Half the briefs stay silent**, by a hash of session and prompt, and every brief records a
  `brief-push` usage line with its arm, ids, named files and lead files (the files its rows link
  beyond those named). `usage-metrics.ts` → `briefFollowThrough` counts a brief as followed when a
  later line of the session reads or edits a lead file, or opens one of its ids.
- **The keep rule is the edit push's** (`scripts/graph-metrics.ts` → `armLines`): once each arm
  holds 100 briefs, shown minus silent must be 10 points or more, or the brief comes out.
- **The grep push and the other four stay off.** Their code stays in `push-select.ts` for the
  replay.

## Consequences

- The parent's transcript never shows the brief (ADR 0026), so digests of the parent session do
  not record it, and the usage line is the only record of what a subagent was told.
- A subagent's hook lines carry the parent's session id, so follow-through counts any later line
  of the session, a sibling subagent's included; both arms share that noise.
- The brief fires for every subagent type, as the replay measured, not only the types
  `SUBAGENT_MATCHER` gives the SubagentStart excerpt.
