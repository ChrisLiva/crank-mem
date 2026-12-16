# crank-mem

Project memory for coding agents: crank-mem records what a project's files contain and what past agent sessions learned, and hands both to each new session.

## Language

### Projects

**Project memory**:
Everything crank-mem keeps for a project: its code graph and its store, which holds its cerebrum.
_Avoid_: Memory (unqualified), context, knowledge

**Project**:
A codebase that crank-mem is installed into.
_Avoid_: Target project, repo, workspace

**Checkout**:
One working copy of a project, such as a teammate's copy or a linked worktree.
_Avoid_: Clone, copy, worktree

**Linked project**:
Another installed project that this project's store names, so recall and citations reach it.
_Avoid_: Linked repo, related project

**Clone**:
The copy of the crank-mem repository made by `git clone` and run from its own directory, used for development.
_Avoid_: Install, source, checkout

**Installed copy**:
A release unpacked under `<crank home>/versions/`, run through the `current` link.
_Avoid_: Install dir, release dir

**Self-update**:
Replacing the installed copy with the latest release, or the one `--to` names, then repairing every registered project with the new version.
_Avoid_: Upgrade, update (unqualified)

### Agents and sessions

**Agent**:
A coding assistant that crank-mem serves: Claude Code or Codex.
_Avoid_: Assistant, model, LLM

**Session**:
One conversation between a user and an agent in a project.
_Avoid_: Thread, conversation, chat

**User**:
A person whose sessions crank-mem digests, known by a user id that crank-mem generates once per person.
_Avoid_: Developer, author, account

**Subagent**:
An agent that a session starts to do part of its work in a separate context.
_Avoid_: Child agent, worker

**Transcript**:
The record an agent keeps of a session's messages and tool calls.
_Avoid_: Session log, history

**Hook**:
A crank-mem program that an agent runs at a fixed point in a session, such as its start or a file write.
_Avoid_: Plugin, callback

**Advisory-only**:
The rule that a hook never fails, blocks or interrupts a session, whatever goes wrong inside it.
_Avoid_: Best-effort, fail-safe

**Injection**:
Text that a hook adds to an agent's context.
_Avoid_: Prompt, nudge, context dump

**Pointer**:
A line in an injection that names the commands an agent can run to read the code or the store.
_Avoid_: Hint, instruction

**Hook channel**:
A route by which a hook's output leaves the hook; each agent shows its model some hook channels and not others.
_Avoid_: Channel (unqualified), output stream

**Model-visible**:
Said of hook output that reaches the agent's model, as opposed to output only the user sees.
_Avoid_: Visible, shown

**Probe**:
A live experiment against an agent that establishes how it behaves, recorded in an ADR.
_Avoid_: Spike, manual test

### Code graph

**Code graph**:
The per-project SQLite store, `.crank/code.db`, of each indexable file's description, token size, symbols with their line ranges, the repo files it imports and its call sites; the hooks keep its file facts current, and the CLI and the daemon parse the rest.
_Avoid_: Graph db, call index, the index

**Anatomy**:
The view `crank-mem anatomy` renders from the code graph: one entry per file with its description, token size and top-level symbols.
_Avoid_: The index, anatomy index, file map

**Call site**:
One place in a file where code calls a name, recorded with its line, the symbol that contains it and the receiver it was called on.
_Avoid_: Call, reference, usage

**Caller/Callee**:
A caller is the symbol whose body holds a call site; the callee is the symbol that site resolves to, or the bare name when it resolves to no single definition.
_Avoid_: Parent and child, dependent and dependency

**Graph list**:
The observations reached through the code graph from a query's seed files and symbols: search ranks them beside its text and meaning lists. A file a query names by path passes its weight to the files it shares an import, namespace, resolved call or contract with; a symbol it names passes its weight to the files of that symbol's resolved callers and callees.
_Avoid_: Related list, neighbour search

**Impact**:
The callers of a symbol, their callers and so on to a depth, which `crank-mem impact` prints as a tree.
_Avoid_: Blast radius, dependents

**Indexable file**:
A file that the code graph may hold; binaries, lockfiles, paths a config excludes and sensitive files are not. Test files are indexable; they are left out only as candidates when a call resolves by a name defined once in the project.
_Avoid_: Tracked file, source file

**Sensitive file**:
A file that may hold secrets, which crank-mem never indexes and no setting can admit.
_Avoid_: Secret file, private file

**Scan**:
A full pass that brings the code graph current: it records every indexable file and parses every file that awaits a parse, rebuilding a corrupt store.
_Avoid_: Reindex, crawl

**Refresh**:
A time-limited pass that brings the code graph's file facts in line with the files changed since the last one.
_Avoid_: Rescan, sync, update

**Churn**:
How often recent commits changed a file.
_Avoid_: Activity, hotness

**Active file**:
A file the code graph ranks first because an agent wrote it or its churn is high.
_Avoid_: Hot file, recent file

**Co-change**:
How often two files change in the same commit.
_Avoid_: Coupling, change affinity

**Contract**:
A name two pieces of code agree on without one importing the other, such as an RPC or a database table. One side provides it and the other consumes it.
_Avoid_: Bridge, API link

### Cerebrum

**Cerebrum**:
The short list of facts that every session on a project should start with.
_Avoid_: Semantic memory, notes, knowledge base

**Bullet**:
One fact in the cerebrum.
_Avoid_: Entry, item, line

**User preference**:
Something a user asked for or corrected about how they like to work, which follows that user into every project.
_Avoid_: Preference (unqualified), setting

**Project convention**:
A bullet that records how a project's code or workflow is done.
_Avoid_: Preference, rule

**Memory bullet**:
A bullet that is neither a user preference nor a project convention: a fact about the project that a session learned.
_Avoid_: Memory (unqualified), fact, note

**Excerpt**:
The part of the cerebrum, after the user's own preferences, that an injection carries when the whole does not fit.
_Avoid_: Summary, slice

**Citation**:
A file path or basename in backticks inside a bullet. The excerpts, consolidation and `stats` check that it exists on disk, and git decides whether it was modified or moved since the bullet's commit; the code graph only places a cited basename or partial path.
_Avoid_: Reference, file link

**Cerebrum archive**:
The bullets that consolidation removed or replaced: each stays in `memory.db` with its reason and is never injected or searched.
_Avoid_: Trash, history

### Capture

**Capture**:
The turning of sessions into observations in the store.
_Avoid_: Ingestion, recording, logging

**Live session**:
A session that is still running, which crank-mem digests at intervals rather than waiting for its end.
_Avoid_: Open session, mid-session, active session

**Digest**:
The result of reading one stretch of a session's transcript: a summary, observations, proposals and stale flags. To digest a session is to produce one.
_Avoid_: Summary, compaction

**Summary**:
The part of a digest that states what the user asked for, what the session investigated, learned and completed, and what it left open.
_Avoid_: Digest, recap

**Observation**:
One typed, titled record of something a session did or learned, with the files it read and modified.
_Avoid_: Memory, note, row, entry

**Session text**:
The conversation of each digested stretch of a session, kept beside the store in `sessions.db`: what the user typed and answered, the assistant's replies, what the agents wrote to the user and to each other, web research, and the paths of files read or changed and the patterns searched for. Shell commands and output, file contents and MCP tool results are left out as blocks of their own, but agents' reports, messages and replies can quote them.
_Avoid_: Transcript, raw text, log

**Store**:
A project's database of digests, observations, proposals and the bullets of its cerebrum.
_Avoid_: Memory (unqualified), memory database, DB

**Snapshot**:
A dated copy of the store that a restore can put back.
_Avoid_: Backup, dump

**Spool**:
The per-user queue of sessions that wait for a digest.
_Avoid_: Queue, inbox

**Spool entry**:
One session's place in the spool.
_Avoid_: Signal, job, task

**Parked entry**:
A spool entry set aside because no digest job can finish it; it returns when its session writes again.
_Avoid_: Failed entry, dead letter

**Digest job**:
One run that digests one spool entry.
_Avoid_: Task, worker

**Daemon**:
The per-user background process that runs digest jobs, one at a time across all projects.
_Avoid_: Service, server, worker

**Gateway**:
The one place where crank-mem asks a model for work, always through the user's own agent login.
_Avoid_: Client, API call

**Redaction**:
The removal of secrets from transcript text before a model, the store or the session text sees it.
_Avoid_: Scrubbing, masking

**Stopped**:
The per-user state in which no digest runs until the user resumes, entered when the gateway cannot use the user's login.
_Avoid_: Paused, off, disabled

### Curation

**Curation**:
The judging of what project memory says: proposals, stale flags and consolidation.
_Avoid_: Upkeep, maintenance, cleanup

**Proposal**:
A bullet that a digest suggests for the cerebrum, pending until consolidation accepts or rejects it.
_Avoid_: Suggestion, candidate

**Stale flag**:
A mark on an observation that a later session showed it to be wrong or replaced, with the reason.
_Avoid_: Outdated, invalid, deleted

**Stale**:
Said only of an observation that carries a stale flag.
_Avoid_: Stale code graph (say behind), stale hooks (say drift), stale hash (say outdated)

**Consolidation**:
The pass after a digest, or once the daemon finds one due, that checks pending proposals, stale flags and affected bullets against the code, then edits the cerebrum.
_Avoid_: Cleanup, compaction, merge

**Upkeep**:
The housekeeping of the store: taking snapshots and deleting observations that have stayed stale too long.
_Avoid_: Curation, maintenance, pruning

### Recall

**Recall**:
An agent's reading of the store and the session text through search, timeline and get.
_Avoid_: Retrieval, lookup, query

**Passage**:
A part of a session's text that search can find and get can open.
_Avoid_: Chunk, snippet, excerpt

**Timeline**:
The observations that surround one observation in time.
_Avoid_: History, context

**Anchor**:
A stored link from an observation, bullet or proposal to a project, file or symbol, held in a form that still resolves after a rename and in any checkout.
_Avoid_: Reference, pointer, link

**File history**:
The observations stored about one file, shown to an agent when it reads that file or asks git about its past.
_Avoid_: File notes, blame

**Surfaced**:
Said of an observation that crank-mem has shown to an agent.
_Avoid_: Hit, returned

**Usage channel**:
One of the routes by which project memory reaches an agent, which the usage log counts: an injection, file history, the edit push, the subagent brief, or a recall or code-reading command.
_Avoid_: Channel (unqualified), source

**Usage log**:
The always-on record of each time project memory reached an agent, one line per use of a usage channel.
_Avoid_: Analytics, telemetry

**Recall reach**:
The share of Claude sessions that ran at least one search, timeline or get.
_Avoid_: Recall rate, adoption

**Surfaced follow-through**:
The share of observations surfaced to a Claude session that the session later opened with get or timeline.
_Avoid_: Follow-through, open rate

**Edit push**:
The callers and covering tests of a symbol, and for an rpc or table provider its consumers, shown to an agent when its edit touches that symbol.
_Avoid_: Impact hint, pre-edit nudge

**Edit follow-through**:
The share of symbols shown an edit push to a Claude session after which the session read or edited one of the pushed files.
_Avoid_: Push rate, caller follow-through

**Subagent brief**:
The stored history of the code files a subagent's prompt names, added to the end of that prompt before the subagent starts.
_Avoid_: Brief push (outside the usage log), task context

**Brief follow-through**:
The share of subagent briefs after which the session read or edited a file the brief's memory links beyond the files it names, or opened one of its observations.
_Avoid_: Brief hit rate

### Install

**Wiring**:
The entries in an agent's settings that make it run crank-mem's hooks.
_Avoid_: Registration, hook config

**Vendored hooks**:
The copy of the running crank-mem's hooks, from a clone or an installed copy, that a project keeps, so that its hooks run without that crank-mem.
_Avoid_: Installed hooks, bundled hooks

**Drift**:
The state of a project whose vendored hooks lag the crank-mem that installed them, a clone or an installed copy.
_Avoid_: Stale hooks, version mismatch

**Backup**:
A copy of a file taken before crank-mem changes it, such as an agent's settings file.
_Avoid_: Snapshot, copy

**Upgrade**:
Repairing one project's install, or every registered project's with `--all`.
_Avoid_: Update, migrate

**Git mode**:
The choice made at init of how git treats crank-mem's files in a project: commit, ignore or exclude.
_Avoid_: Tracking mode

**Registry**:
The per-user list of projects that the dashboard shows and that `crank-mem upgrade --all` repairs.
_Avoid_: Project list, index

**Dashboard**:
The read-only local web page that shows each registered project's observations, curation, health and usage.
_Avoid_: UI, console, admin
