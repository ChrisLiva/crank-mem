# 0025 — Session text lives in `sessions.db` beside the store (probe-verified)

Date: 2026-12-11. Status: accepted.

## Context

A digest reads a stretch of a Claude Code transcript, stores observations in `memory.db` and keeps
nothing of the text it read. Two measurements show the cost:

- A loss eval of 30 recall questions answered 23 correctly. Of the other 7, 3 facts were absent
  from the store and 4 were in it but not surfaced. One absent fact was a probe-method detail
  that only a subagent's report held.
- Claude Code deletes old transcripts. On a copy of this repo's `memory.db`, 12 of 107 digested
  sessions had no transcript left.

This ADR records what the first stage keeps, which is the capture only: no search, ranking or
index reads the text yet. Two defects in earlier builds shaped the rule. The first rule was a
denylist, and a review found shell output reaching the file through Monitor events, unnamed
tools and MCP results. A second review found that the `digest on` line said no shell output or
file contents were kept, while agents' reports and messages, about 72% of the stored prose,
quote both.

## Versions

- Claude Code 2.1.266 through 2.1.345 (20 versions) wrote the 357 top-level transcripts under
  `~/.claude/projects/` that every count below reads, taken on 2026-12-11. The scan covered 106
  project folders, and 93 of them hold a top-level transcript.
- bun 1.4.5, node 26.15.0, macOS 27.2.0 (Darwin 27.2.0).
- The code probed is branch `session-text-capture`. The counts below were rerun at `8bdd9a4`, except
  finding 1's record-shape and tool-call counts and the figures Method names as carried. Finding 1's
  were measured earlier on the same corpus and have grown slightly since (peer messages 1,533 and
  `Bash` calls 8,234 at the last rerun).

## Method

`.crank/` is not in git, so the probe scripts lived in `.crank/session-text/probes/` of the
working clone and are not part of the repo. Each probe reads transcripts and writes nothing,
except the audit, which writes the prose it finds to a folder it is given; delete that folder
straight after. What each one counts:

- **Record shapes.** Counting user text blocks in `~/.claude/projects/*/*.jsonl` by leading tag,
  by `isMeta`, by `origin.kind` and by `<result>` or `<event>` inside a task notice, and counting
  `tool_use` names and their input keys.
- **Audit.** Runs `distill` over a sample of 48 transcripts and totals the prose by the kind of
  block it came from, and flags token-like strings, JSON blobs, `[redacted]` marks and cookie
  headers.
- **Full scan.** Runs `distill` over all 357 transcripts and counts, in the prose, a shell line, a
  shell tag, an MCP line, a file-tool result, an unknown tool's result, `Write` content, a JWT, a
  `gh*_` token, an `sk-` key, an AWS key, a private-key block, a `user:pass@` URL and a cookie
  header.
- **Where.** For each shell or cookie hit the full scan finds, prints the kind of block that holds it.
- **Pasted.** Counts, per transcript with a `<pasted_content id>` block, the tags and the terminal
  text left in the prose.
- **Compact.** Counts the compaction summaries (`isCompactSummary`) that reach the prose.
- **Same input.** Compares `distill`'s `text` on `main` with the branch's over every transcript, so
  the digest model's input is shown unchanged.
- **Busy store.** Opens `sessions.db` while a second connection holds its write lock.

The loss eval and the missing-transcript count in Context, and the match ranks in finding 10, were carried
from the plan and not rerun, since no probe exists for them, and the errcodes in finding 8 were carried
from an earlier round, since the last run did not print them.

## Findings

Each reading is from 2026-12-11.

1. **Record shapes the rule reads.**
   - Peer agents' messages are user records with `isMeta: true` and `origin.kind: "peer"` whose
     text starts `Another Claude session sent a message:` (1,505 records, 2.1.322 onward).
   - Skill file copies are `isMeta` texts starting `Base directory for this skill:` (238 records).
     About 294 `isMeta` records are `<system-reminder>` texts that Claude Code writes around queued
     messages and background-task updates (241 open with a tools-used list, 53 with "About the …").
     The rule drops them, since only a peer's `isMeta` text is prose. 233 `isMeta` records are `<local-command-caveat>`.
   - Task notices are non-meta records with `origin.kind: "task-notification"`: 551 hold a
     `<result>` (523 name an `Agent` call, 8 a `SendMessage` call, 1 a `Workflow` call, and 19 name
     no call), 153 are summary-only (144 from `Bash`), and 6 hold an `<event>`, all from `Monitor`
     on 2.1.328.
   - The user's own `!` shell is `<bash-input>` and `<bash-stdout>` (9 each). `<local-command-stdout>`
     appears in 66 records. 12 transcripts hold the `<pasted_content id=…>` tag anywhere, and 10 user
     texts hold a real pasted block, mostly terminal logs, one of them sourcing a `.env` file.
   - Tool calls: `Bash` 8,170, `Agent` 1,614, `Edit` 1,335, `Read` 962, `Write` 368, `ToolSearch` 77,
     `AskUserQuestion` 51, `Skill` 50, `SendMessage` 39, `Grep` 20, `WebSearch` 10, `Monitor` 7,
     `TaskStop` 7, `Workflow` 2, `WebFetch` 1, a handful each of `ListAgents`, `Artifact`,
     `ScheduleWakeup`, `EnterWorktree`, `ExitWorktree`, `ReadNotifications`, `SendUserFile` and
     `SendFeedback`, and MCP tools from claude-in-chrome, playwright, imagegen, Gmail and ccd_session.
     The allowlist drops every one of them that is not named under Decision. `Task`, `Glob`, `NotebookEdit`, `TaskOutput`, `BashOutput`, `PowerShell`,
     `MultiEdit`, `LS`, `NotebookRead` and `ExitPlanMode` do not appear.
2. **Order in a transcript is not time.** Of 45,441 consecutive record pairs, 339 run backward in
   time and 686 share a timestamp, so a timestamp cannot say which of two positions comes first.
3. **What the rule stores.** The audit's `kinds` hold only assistant text, typed text, slash
   commands, agents' finished-task notices, peer messages, calls of `Agent`, `AskUserQuestion`,
   `SendMessage`, `WebFetch`, `Read`, `Edit`, `Write` and `Grep`, and results of `Agent`,
   `AskUserQuestion`, `SendMessage` and `WebFetch`. No `Bash`, `Monitor`, MCP or other entry appears.
4. **Most of what is stored comes from agents.** In the second review's audit of 48 transcripts, the stored prose
   was 52.9% peer messages, 11.2% `Agent` results, 5.2% `Agent` prompts and 2.9% finished-task
   notices. 64 of 225 peer messages quoted test-runner output with absolute local paths, and the worst
   was a 28 KB hand-back quoting 8 KB of `old_string` and `new_string` edits to a `.tex` file, text
   that the rule strips from the `Edit` call itself.
5. **The full scan.** 357 files, 17,748,657 characters of prose. `bashLine` 2, `bashTags` 3 and
   `cookieHeader` 1; `mcpLine`, `fileResult`, `unknownResult`, `writeContent`, `jwt`, `ghToken`,
   `skKey`, `aws`, `pem` and `basicAuthUrl` are 0. The where probe prints 6 hits, 5 inside peer
   messages and 1 inside assistant text, so each is a quote in a reply, report or message the rule
   keeps. The audit finds 15 `[redacted]` marks and no credential shape.
6. **Pasted blocks and compaction.** In the 12 transcripts that hold the `<pasted_content>` tag, no
   tag and no terminal text is left in the prose. 32 transcripts hold a compaction summary, and 0
   summaries reach the prose.
7. **The model's input is unchanged.** `distill`'s `text` on `main` and on the branch agree on all
   357 transcripts over 2,856 runs at a 400,000-character cap.
8. **A busy store is not a damaged one.** SQLite reports "file is not a database" as errcode 26 and
   "database is locked" as errcode 5 under bun 1.4.5 and node 26.15.0. With another process holding
   the write lock, a store at the current version opens in 1 ms.
9. **Size.** Over this repo's 95 transcripts the prose is 8.52 MB across the 30.7 days they span, which
   is 8 to 9 MB a month as plain text with no index.
10. **A stored link by matching after the fact is weak.** Matching an observation to its stretch by
    search held the right chunk at rank 1 for 9 to 12 of 26 checkable questions (35 to 46%).

## Decision

- **The file.** The text lives in `.crank/sessions.db`, a sibling of `memory.db`, written only by
  `src/daemon/text-store.ts`. `deltas` holds one row per digested stretch, linked to its digest by
  `digests.id` and `created_at` (a bare id is not enough, because `restore-memory` reuses ids), and
  `coverage` holds the position each session is accounted through. `memory.db`'s schema does not
  change. No hook opens or names `sessions.db`.
- **On with digests, with a switch and a purge.** `session-text on|off|purge` controls it. The switch
  is `session_text` in the `config.local.json` beside the store, so a linked worktree obeys its main
  checkout. Only `false` turns it off, and a file that exists but does not parse reads as off. Every
  write re-reads the switch inside its own write transaction, so `off` stops every later write.
- **Prose only, by allowlist.** A block is stored only when a list names it, so a tool or record
  shape that Claude Code adds later stores nothing until it is probed and named.
  - Assistant text.
  - User text in three shapes: a peer agent's message (`isMeta` with `origin.kind: "peer"`); an agent's
    finished-task notice (starts `<task-notification>`, holds `<result>` and no `<event>`, and its
    `<tool-use-id>`, when it has one, names a call in the file whose tool is on the result list); and
    any other non-meta text that does not start with `<`, or starts with `<command-name>` or
    `<command-message>`. A pasted block in typed text becomes `[pasted content omitted]`.
  - Calls: `Agent`, `Task`, `AskUserQuestion`, `SendMessage`, `WebSearch` and `WebFetch` with their
    whole input cut at 500 characters; `Read`, `Edit`, `Write` and `NotebookEdit` with only
    `file_path` or `notebook_path`; `Grep` and `Glob` with only `pattern`, `path` and `glob`.
  - Results: only those of `Agent`, `Task`, `Workflow`, `AskUserQuestion`, `SendMessage`, `WebSearch`
    and `WebFetch`, whose call is in the file, cut at 500 characters (4,000 for `Agent`, `Task` and
    `Workflow`).
  - Redaction runs first, and a call on a sensitive file keeps `[sensitive file omitted]`.
- **Agents' reports, messages and replies are kept as written.** They can quote command output and file
  text, and redaction is the only filter on that text. The `digest on`, `init`, `upgrade` and
  `session-text on` lines and every doc say so.
- **The announcement is its own marker.** `session_text_announced` in `config.local.json` records that a
  person was told. It gates nothing: capture starts at once. A run records it only when
  `CRANK_UNATTENDED` is unset and `cliActor` (ADR 0012) reads the shell as `manual`. The daemon's
  children print to nobody and record nothing, and an agent's run prints for the model and records
  nothing, so the next person's run says it. ADR 0012 reads a Codex shell as `manual` until its
  stage 6, so a Codex agent's run still records it.
- **Back-fill.** `crank-mem text-job`, run by the daemon when nothing else is due, stores the missing
  stretch of each digested session whose transcript still exists, as one row with no digest link. It
  makes no model call and starts no new session once 30 seconds have passed.
- **Record order, not time, moves coverage.** Finding 2 rules timestamps out. `placeOf` answers where a
  position stands against another by the order of records in the file. The back-fill, `on` and `purge`
  move a session's coverage unless the transcript proves it is already past the `memory.db` position;
  a transcript that cannot be read counts as behind, so `purge` and `on` never leave a session open to
  the back-fill. The first limit under Consequences is what that costs.
- **Locks.** `on` and `purge` take `sessions.db`'s write lock, then `memory.db`'s, and `on` commits its
  marks before it writes the switch. A digest never holds both locks at once and its `memory.db` write
  never waits on `sessions.db`; after that commit it waits up to the text store's busy budget (10 s)
  for `sessions.db`, and settles its spool entry only afterwards.
- **`purge`** deletes every row under `secure_delete`, marks every session purged so the back-fill never
  restores it, rebuilds the file and empties its log. It never deletes a store it finds busy, replaces
  a file only when SQLite calls it damaged, and exits 1 asking for a rerun when another process's read
  keeps the log from emptying. It never touches the transcripts under the Claude config dir, copies of
  the project folder, or backups the operating system made.
- **Left out of this stage:** search and every read surface, chunks, a full-text index, vectors,
  snapshots, a size cap, an age limit and a stale hint.

## Considered options

- **The denylist as first built** (everything is prose except shell and file tools): rejected because
  the review's probes showed Monitor events, background-output tools, unnamed tools and MCP results
  reaching the file. An allowlist fails toward storing less.
- **All distilled text:** rejected because it adds shell commands and output, file contents and MCP
  results, which are the blocks most likely to carry secrets and the least useful to recall.
- **Text inside `memory.db`:** rejected because a `SCHEMA_VERSION` rise costs a pre-migration copy of
  every registered store, never trimmed, and makes `rollback` refuse to go back. The owner also deferred a
  snapshot and retention policy for text, which a file of its own leaves open.
- **Chunk vectors now:** deferred. Stage 2 adds chunks and a full-text index as `sessions.db` schema
  step 2, rebuilt from `deltas.text`, so nothing here needs rewriting.
- **A stored observation-to-chunk link:** rejected because a link made after the fact was right 35 to
  46% of the time at rank 1 (finding 10). The link by digest id and `created_at` is exact for every
  stretch a digest wrote.
- **Holding capture until the user is told:** not chosen. The owner chose a marker only, so capture
  starts at once and the line stays true because it says text "is kept".
- **Dropping agents' reports and messages:** not chosen. It would cut about 72% of the stored prose and
  lose facts that live only there; one of the loss eval's three absent facts was in a subagent's report.

## Consequences

- Text outlives the transcripts Claude Code deletes.
- It lives in the project folder, where backups and sync tools copy it. `purge` does not reach those
  copies.
- Agents' reports, messages and replies carry command output and file text into the file, and redaction,
  which does not mask a secret with no key name or vendor shape, is their only filter.
- A tool Claude Code adds later stores nothing until named. The rule for peer messages depends on
  `origin.kind: "peer"`, and the rule for notices on the task-notification shape, so a rename stores
  less, never more. No transcript here holds `ExitPlanMode`, so its plan text is not stored.
- About 8 to 9 MB a month on a repo like this one, with no snapshot, size cap or age limit yet.
- Known limit: a `restore-memory` can put a session's `memory.db` position before its stored coverage.
  When the two positions share or reverse their timestamps and the transcript cannot be read when `on`
  or `purge` runs, that command moves coverage back to the restored position. The next digest of the
  session then stores nothing if it ends at the stored end, and moves coverage forward again, or stores
  the overlap a second time if it runs past that end. After `purge`, the next digest can store the
  overlap, the reply the purge deleted, again. A case needs all four conditions: the restore, the tied
  or reversed timestamps, the unreadable transcript when the command runs, and a later digest of the
  session. A transcript Claude Code deleted never becomes readable, so it starts none of them.
- Known limit: the `<system-reminder>` records Claude Code writes around queued messages and
  background-task updates are not stored, so what they carry (the tools used, "About the …" notes)
  is not in the text.
- A daemon-run `upgrade` never tells anyone, so an installed copy that updates itself says nothing until
  a person runs `digest on`, `init` or `upgrade`. A damaged `sessions.db` stops
  capture, and the daemon's children run with their output discarded, so a digest's
  `session text skipped (damaged)` reaches nobody. The line a person's `init`, `digest on` or `upgrade`
  prints says the store cannot be opened, and that run records the marker even then, so the problem is
  reported once. `session-text on` does neither: with a store it cannot open, it prints that session text
  stays off, naming the store and its status, exits 1 and records nothing. Capture then stays stopped
  with no further notice until the store opens again or `purge --yes` replaces a damaged one.
- `uninstall --delete-crank` deletes `sessions.db`, `-wal` and `-shm`.

## Re-probe method

1. After a Claude Code release that changes a transcript shape, rerun the record-shape counts under
   Method over `~/.claude/projects/` and compare them with Findings 1 and 2: `isMeta` on skill and
   command copies and the `<system-reminder>` texts written around queued messages and background
   tasks, `origin.kind: "peer"`, the
   `<event>`, `<result>` and `<tool-use-id>` of task notices, `<pasted_content id>` and
   `isCompactSummary`.
2. Run the audit and read the `kinds`: every entry must be one the Decision names, with no `other`,
   `Bash`, `Monitor` or `mcp__` entry. Delete the folder it writes.
3. Run the full scan and read the `where` hits: each must sit inside a kept reply, report or message.
   A non-zero `mcpLine`, `fileResult`, `unknownResult`, `writeContent` or credential count means a
   shape escaped the lists; name it and probe it before changing the rule.
4. Run the same-input probe over every transcript; any diff means the digest model's input changed.
5. Record the Claude Code versions the new run covers in this ADR.
