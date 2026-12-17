# crank-mem

Project memory for coding agents (Claude Code + Codex). Maintains a
code graph, `.crank/code.db` (every file's description and token count, its
symbols, imports and call sites), and a cerebrum, the bullets kept in `.crank/memory.db`,
injected at session start; Claude Code subagents get a 2 KB cerebrum excerpt;
refreshes the graph on writes. With digests on, Claude Code sessions are digested
automatically into a per-project store, `.crank/memory.db`, and the conversations they cover are kept as
session text in `.crank/sessions.db`; agents search both
with `crank-mem search`, `timeline` and `get`, and the store shows up at session
start and when an agent reads a file it covers. After a digest, consolidation
checks what sessions proposed against the code and keeps the cerebrum's bullets in `memory.db`; no
hook asks the agent to keep memory. Advisory-only — hooks always exit 0.

## For users

### Install

```sh
curl -fsSL https://github.com/ChrisLiva/crank-mem/releases/latest/download/install.sh | sh
cd <your project> && crank-mem init
```

The installer downloads the latest release into `~/.crank/versions/<version>`,
checks it against its `.sha256` (a mismatch installs nothing), then runs that
version's `crank-mem self-install`. It installs the release's production
packages, points `~/.crank/current` at the version, links `crank-mem` into
`~/.local/bin`, downloads the local search model, and offers to add the bin
dir to your shell's rc file when it is not on PATH. Pass flags after `sh -s --`:
`--to v<version>` installs that tagged release instead of the latest,
`--bin-dir <dir>` links `crank-mem` into another directory, and `--yes`
accepts every question:

```sh
curl -fsSL https://github.com/ChrisLiva/crank-mem/releases/latest/download/install.sh | sh -s -- --to v0.12.0 --bin-dir ~/bin
```

Run over an install from a clone, `self-install` replaces a `crank-mem` link
that points into the clone and offers to repoint every registered project at
`~/.crank/current`.

To update, run `crank-mem self-update`, or `crank-mem self-update --to vX.Y.Z`
for a tagged release. It installs the release next to the running one, points
`~/.crank/current` at it, then runs the new version's `crank-mem upgrade --all`,
which repairs every project in `~/.crank/projects.json`. The previous version
stays installed, and `crank-mem rollback` returns to it and repairs every project
with it. Going back to an older version, by `rollback` or `self-update --to`,
refuses when a project's memory store has a schema newer than that version reads:
it names those projects and points to `crank-mem restore-memory`.

crank-mem checks for a newer release on its own: the daemon checks when it
starts and the last check is over 24 h old, and the dashboard checks when it
starts and every 24 h after. `crank-mem self-update --check` checks now and
prints the installed and latest versions. `crank-mem self-update --check-daily off`
or `CRANK_NO_UPDATE_CHECK=1` turns the automatic checks off. With
`crank-mem self-update --auto on`, the daemon applies a newer release between
digest jobs, so auto mode acts only while digests are on (`crank-mem digest on`).
The last check and these settings live in `~/.crank/update.json`.

`crank-mem upgrade` in one project repairs that project. It adds the
same allow rules `init` adds (listed under `crank-mem init` in Commands) to the wired Claude settings file, adds hook wiring the install lacks (such as `SubagentStart`), rewrites hook commands crank-mem
wrote to the current form, and removes crank hooks from the Claude settings
file the git mode does not use, since wiring in both runs every hook twice.
It brings every item back to the choices init recorded in `.crank/config.json`:
when init wired Codex it re-wires `.codex/hooks.json` and removes the `[features]`
snippet older releases appended to `.codex/config.toml`, it re-vendors `.crank/hooks/` whenever it differs from the running crank-mem,
and it imports a leftover `.crank/cerebrum.md` and the crank home's `preferences.md` into the stores (see `crank-mem upgrade` under Commands). When init recorded `--codex-trust write`, it
recomputes the trusted hashes only when one is missing or outdated. A failed
repair prints a warning, every other repair still runs, and the upgrade exits 1.
A hook command you edited stays as written. It replaces a `.crank/.gitignore`
that is not the current allowlist, which admits only crank-mem's tracked files
to git. In commit mode it also removes
crank-mem's own `.crank/` ignore block, left by an earlier ignore or exclude
mode init, so `config.json` can be tracked. In ignore or exclude mode it adds
the `.crank/` ignore block back to `.gitignore` or `.git/info/exclude` when
it is missing. An upgrade that changes nothing
writes no backup.

Hook commands are guarded,
`[ ! -f <script> ] || bun --no-env-file --config=/dev/null <script>`, so a
checkout that has the committed settings file but no `.crank/hooks/` exits 0
instead of reporting a hook error. Codex hashes each hook command for its
trust check, so the first upgrade that rewrites the Codex commands makes
Codex ask once for a hooks review: open codex in the project and accept it.
An install made with `--codex-trust write` skips that, because upgrade
recomputes the trusted hashes.

Requires bun, or node >= 23.6 (runs TypeScript directly).

### Commands

- `crank-mem init` — wire hooks into `.claude`/`.codex`, add the `Bash(crank-mem search *)`, `Bash(crank-mem timeline *)`, `Bash(crank-mem get *)`, `Bash(crank-mem outline *)`, `Bash(crank-mem unfold *)`, `Bash(crank-mem callers *)`, `Bash(crank-mem callees *)`, `Bash(crank-mem impact *)` and `Bash(crank-mem anatomy *)` allow rules to the Claude settings file so agents run the recall and code-reading commands without a prompt, seed `.crank/` with the project named after its folder (`-2`, `-3`, … added when another installed project has that name; set `name` in `.crank/config.json` to change it), record every file in `.crank/code.db` and start the daemon that parses them; removes crank hooks from the other Claude settings file
- `crank-mem scan` — bring `.crank/code.db` current: record every indexable file, then parse every file that awaits a parse, with a `crank-mem: parsing N/M files…` line on stderr every 200 files. It deletes and rebuilds a store that is corrupt, at another schema version or unreadable, and fails with the OS error when it cannot delete one
- `crank-mem digest on|off|resume` — turn background digests on or off for this checkout, a switch kept in the gitignored `.crank/config.local.json`; `resume` clears a stop and restarts the daemon; `on` also queues the Claude Code sessions started in the project root in the last 7 days that have no digest yet. `crank-mem init` asks whether to turn digests on (`--digest on|off`; `--yes` leaves them off)
- `crank-mem session-text on|off|purge [--yes]` — the project's switch for keeping each digested session's conversation in `.crank/sessions.db` (see Digests). `on` and `off` write the switch into the gitignored `.crank/config.local.json` beside the store, so every linked worktree of the project follows its main checkout's switch, while a second clone has its own store and its own switch; `off` stops capture and the back-fill but keeps what is stored; `on` after `off` leaves the sessions digested while it was off without text. `purge` deletes every stored row and the bytes the file and its log held, asks first (`--yes` skips the question; with no terminal and no `--yes` it deletes nothing and exits 1), replaces a `sessions.db` that is not a database, never deletes one another process holds open (it prints `sessions.db is busy; nothing deleted` and exits 1), and exits 1 asking for a rerun when the log will not empty while another process reads it. It never touches the Claude Code transcripts under `~/.claude`, copies of the project folder, or backups the operating system made. `on` and `off` print why and change nothing when `config.local.json` exists and does not parse as a JSON object; fix or delete that file first.
- `crank-mem search <query>` — search stored memory and session text by meaning or keyword (`--limit`, `--type` (`--type text` lists only passages of the stored session text, one per session, up to `--limit`, and `--type` of any other kind leaves them out), `--since YYYY-MM-DD`, `--file` (which leaves them out too), `--project <name>` to search only that project's store, and `--stale` to include observations flagged stale, marked `[stale]`); keyword only until `setup` has run. Under the ranked list a search with no `--type` and no `--file` prints a `Session text` section of up to 5 passage lines, one per session, each a `#t<id>` handle, a date and a preview, taken from this project and the projects it links to; a project whose session text is off contributes none
- `crank-mem timeline <id>` — the observations around one id (`--depth`)
- `crank-mem get <id...>` — print stored observations (`<id>`), bullets (`#b<id>`, `<name>#b<id>` for another project's, `u<id>` for the user's preferences) and session-text passages (`#t<id>`, `<name>#t<id>` for another project's) in full; a passage prints with its position among its session's passages and the handles of the passages before and after it, and a passage of a project whose session text is off is not printed, with a note on stderr when the project is this one; an observation prints who wrote it (`by you`, or `by user <first 8 characters of their id>` for a digest from another user's home), the date and reason of a stale flag, and a `symbols:` block of the symbols the digest named, each marked `(unresolved)` when the file as parsed now no longer declares it
- `crank-mem outline <file>` — print a source file's symbols as folded source with start-end line ranges, members under their class; a long outline ends with a `--from <line>` command for the next page
- `crank-mem unfold <file> <symbol|line>` — print one symbol in full with line numbers and its doc comment, by bare or qualified name or by any line inside it; every match prints
- `crank-mem callers [<file>] <symbol>` — list the call sites of a symbol, grouped by file with the calling symbol and the source line, then the sites that name it with no single definition; a call resolved by name rather than by import is marked `(inferred)`
- `crank-mem callees [<file>] <symbol>` — list the calls made inside a symbol, grouped by the file defining each callee, then the calls with no single definition
- `crank-mem impact [<file>] <symbol>` — the callers of a symbol, their callers and so on as a tree (`--depth` 1 to 3, default 2); given only a file, each of its symbols with callers, then the files importing it and the files that change with it
- `crank-mem anatomy [<dir>]` — one entry per indexed file under the directory, in path order, with its description, token count and top-level symbols; a long listing ends with a `--from <path>` command for the next page
- `crank-mem restore-memory [--user] [<file>]` — put a `memory.db` snapshot back: the named file, or the newest one in `.crank/backups/memory/`; with `--user`, a `~/.crank/preferences.db` snapshot from `~/.crank/backups/preferences/`, from any directory. It checks the snapshot's integrity and schema version, saves the current store as a snapshot first so the restore can be undone, then migrates the restored store to this version. A `memory.db` snapshot from before the bullets moved into the store holds none, so the restore imports the `cerebrum-<stamp>.md` copies `upgrade` set aside under `backups/imported/` again
- `crank-mem setup` — install crank-mem's packages, build the dashboard into `dashboard/dist/`, and download the local search model into `~/.crank/models`; an installed copy installs only production packages and skips the dashboard build, since its release ships one
- `crank-mem stats` — code graph report; memory health (cerebrum bullets injected against total, project conventions left out, the oldest bullet left out, cited paths that still exist); capture health (a status line naming the first problem and the command that fixes it, digest on, off or stopped, daemon, spool waiting and parked, `linked projects: N of M resolve` (how many of the store's linked projects are installed here), store counts, last digest, the month's cost at list price, pending `proposals`, `stale` rows, the last `consolidation` and its outcome, `last snapshot`, embedder); repos sessions touched that have no crank-mem install (`not installed`); whether Codex threads got the injection and whether its hook trust is current
- `crank-mem dashboard` — serve a read-only memory dashboard on `127.0.0.1` until Ctrl-C: a Health board of every registered project (capture status, the command that fixes a stalled one, cost and 30-day digests), then each project's Health, Curation, Usage and Memory views, with per-day charts in Health and Usage. It prints `crank-mem dashboard: http://127.0.0.1:<port>/?token=<token>` and opens that URL in the browser; the token, kept in `~/.crank/dashboard.json`, trades for a session cookie. `--port <n>` picks the port (default `38700` plus your uid mod 100), and `--no-open` skips the browser. It refuses until `setup` has built the dashboard
- `crank-mem upgrade [--all]` — re-vendor hooks and repair their wiring after an update, and add the project to `~/.crank/projects.json`, the list the dashboard shows; `--all` installs crank-mem's packages once, then repairs every project in that list, skipping a missing root and a project whose repair lock is held. Each repair also brings `.crank/code.db`'s file facts current, starts the daemon on files that await a parse, and deletes the `anatomy.md`, `anatomy-index.json` and `anatomy-index.lock` that earlier releases kept. It writes the project's id into `config.json` when it has none, and prints `project id unavailable: <reason>` when it cannot (a repository with no commit yet), `ignored invalid config.json id "…"` when it replaces an id that is not a root commit or UUID, and `orphaned project <name>: <n> refs resolve to no registered project` for each project name in the store that no registered project answers to; it moves a `.crank/cerebrum.md` into `memory.db` and `~/.crank/preferences.md` into `~/.crank/preferences.db`, each bullet a row, setting the file and its archive aside under `backups/imported/` (`~/.crank/backups/preferences/imported/` for the preferences) and deleting them, and prints `crank-mem: moved <n> bullets from <file> into <store> (<m> lines left out; copy at <path>).` When `.crank/cerebrum.md` is missing and `memory.db` holds no bullet row, it recovers the file from git history as the most recent commit that deleted it left it (a teammate who pulled the commit that dropped it), saves that text under `backups/imported/` and prints the same line with `.crank/cerebrum.md (git <sha12>)` as the source; it stays silent when git holds no such commit.
- `crank-mem self-update [--to vX.Y.Z]` — install the latest release, or the tagged one, as the paragraph above describes; older ones are removed, except the one this process, a live daemon or a live dashboard runs. It refuses in a clone, which updates with `git pull`
- `crank-mem rollback` — make the previous installed version the current one and repair every registered project with it. It refuses in a clone
- `crank-mem self-uninstall` — remove the installed crank-mem: stop the daemon, offer to run `crank-mem uninstall` in every registered project (`--yes` accepts), then remove `~/.crank/versions/`, the `current` link, the `crank-mem` link in the bin dir (`--bin-dir <dir>`, default `~/.local/bin`) and the PATH block in your shell rc file. `--purge` also removes the state crank-mem keeps in `~/.crank` (the spool, models, registry, dashboard token, daemon files and the preferences store with its snapshots) and nothing another tool keeps there
- `crank-mem uninstall` — remove all wiring, offer backup restore: `--restore` puts each project file crank-mem changed back as it was before crank-mem first changed it and deletes the files crank-mem created, while files outside the project, such as `~/.codex/config.toml`, only lose crank-mem's entries; `--delete-crank` deletes only the files crank-mem writes in `.crank/`, `code.db`, `memory.db` and `sessions.db` and their `-wal` and `-shm` files included, and removes the directory only when nothing else is left in it; it exits 1, naming the file, when it cannot remove crank-mem's entries from a file (one that is not valid JSON, or one it cannot read or write)

### Layout under `.crank/`

`code.db` (the code graph, derived data that `crank-mem scan` rebuilds, kept out of git),
`memory.db` (digested memory and the cerebrum's bullets, kept by consolidation, kept out of git; a bullet
consolidation removed or replaced stays in it with its reason and is never injected or searched), `sessions.db` (the session text: the conversation of each digested stretch, the passages it is cut into with their keyword index, and how far each session is covered, kept out of git), `config.json` (with the project's `id`: its first root commit, or a random UUID in a folder outside git), `config.local.json` (the per-checkout digest switch, the project's session-text switch and announcement, and the clone's `clone_root`, kept out of git), `hooks/` (vendored), `backups/` (init/upgrade backups,
plus `backups/imported/`: the `cerebrum.md` and `cerebrum-archive.md` that `upgrade` moved into `memory.db`, and `backups/memory/`: the daily snapshots of
`memory.db`), `usage.jsonl` (the always-on usage log, kept out of git: one line
per session start, subagent start, subagent spawn, file read and edit of an indexed file the hooks handle, and per
`search`, `timeline`, `get`, `outline`, `unfold`, `callers`, `callees`, `impact` and `anatomy` run; at 4 MiB it rotates
to `usage.1.jsonl`, replacing the older one). A `journal.md` from an earlier
release stays on disk, but nothing reads or writes it.

`.crank/.gitignore` is an allowlist: it ignores everything in `.crank/` except
`config.json`, `journal.md` and `hooks/`. In commit mode, `memory.db`, and so the cerebrum, backups, the
lock file, the debug log and files another tool writes into `.crank/` stay
out of git. `init` backs up a `.crank/.gitignore` that another tool wrote
before replacing it.

### Subagents

Claude Code fires `SessionStart` only in the main session, so crank-mem wires
`SubagentStart` too. Each `general-purpose`, `Explore`, `Plan` and
`workflow-subagent` subagent gets a 2,048-byte cerebrum excerpt, split between
the user's own preferences, project conventions and the newest memory bullets, a pointer to `crank-mem search` for the rest, a
pointer to `crank-mem outline` and `unfold`, and, when the project has a
readable `memory.db` or digests are running, a recall pointer to
`crank-mem search`, `timeline` and `get`; custom and plugin agents get nothing. The parent session does not see it. See ADR 0007.

When a Claude subagent of any type makes its first tool call, the `PostToolUse`
hook `subagent-brief.ts` reads the subagent's task from its transcript and adds a
brief to that call's result: up to 2 stored memory lines for each of the first 4
code files the task names, by path or by a symbol they define, in at most 1,024
bytes. It leaves out prose files such as `CLAUDE.md`, whose history covers every
topic. The hook never changes the `Agent` call itself, so auto mode reviews the
spawn as Claude wrote it. Every subagent records one `brief-push` line in
`usage.jsonl`, from which the Usage view shows how often a session went on to the
files a brief pointed to. The parent session does not see the brief. See ADRs
0027 and 0029.

### Edit push

Before a Claude `Edit` or `Write` or a Codex `apply_patch` changes a function,
method or class that the code graph knows, the `PreToolUse` hook `pre-edit.ts`
shows the agent the symbol's callers, the test files that cover it and, for an
rpc or table provider, the lines that consume it. It shows
each symbol once per agent per session, at most 3 symbols per tool call and 1,024 bytes each,
and stays silent for a new file, a file the graph has not parsed yet or a graph
that stays locked past 200 ms. Half the symbols, chosen by a hash of the
session, stay silent so the dashboard's Usage view can compare what agents do
next with and without the push; every edit of an indexed file records one
`edit-push` line in `usage.jsonl` either way. Codex hashes the `PreToolUse`
command like any other hook, so the first `crank-mem upgrade` that wires it
makes Codex ask for a hooks review: open codex in the project and accept it. See
ADR 0019. In a linked worktree checkout it shows only when the file's bytes
equal the main checkout's parsed file, because the code graph describes the main
checkout.

### Digests

`crank-mem digest on` turns digests on for a checkout of a project. It writes
the switch to the gitignored `.crank/config.local.json`, so a teammate's checkout
or a linked worktree stays off until someone runs it there. It also queues the
sessions that ran before the switch: each Claude Code transcript from the last 7
days whose session started in the project root and that the store holds no digest
of. Claude Code's Stop and
SessionEnd hooks then write the session's entry into a per-user spool under
`~/.crank` (or `$CRANK_HOME`), which crank-mem creates at mode 0700 and from
which it removes group and other access when it already exists. They also
start a small detached daemon, one per user, which runs one digest job at a
time across all projects and exits when idle. A job reads the session's new
transcript records, removes
`<private>` and `<system-reminder>` blocks, redacts secrets (always on, with no
setting to turn it off), asks Haiku for typed observations and a summary,
stores them in `.crank/memory.db`, and embeds them locally for search by
meaning.

Each job also keeps the conversation it digested, its session text, in
`.crank/sessions.db`, a file of its own beside `memory.db` that git ignores. It is on whenever digests are on;
`crank-mem session-text off` turns it off for the project and `crank-mem session-text purge` deletes
what is stored. Sessions digested before the feature, whose Claude Code transcripts still exist, are
filled in from those transcripts by a background job that makes no model call. Each stretch is also cut into
passages of up to 1,500 characters with a keyword index, which `crank-mem search` reads: a plain
search prints up to 5 passage lines under its ranked list, `--type text` lists only passages, and
`crank-mem get '#t<id>'` opens one in full. A search reads the session text of the project and of the
projects it links to, and `crank-mem session-text off` in a project hides that project's text from its own
searches and from those of the projects that link to it. A passage handle holds
until the passages are next re-cut, then answers as not found. No snapshot or age limit applies to the
file, and it outlives the transcripts, which Claude Code deletes after a while. The passages and their
index take more room than the text: on this repo's file of 9,297,920 bytes, one measurement showed them
adding 17,977,344 bytes, so the file holds about three times the size of the text alone; the text grew by
8 to 9 MB a month in a project as busy as this one.

What it keeps: your typed messages and answers (a pasted block becomes `[pasted content omitted]` and the
words around it stay), the slash commands you ran with their arguments, the assistant's replies, the
prompts, reports and messages that agents send each other, web research, the paths of the files agents
read or change, and the patterns they search for. What it leaves out as blocks of their own: shell commands
and their output (yours with `!` too), file contents and the content of `Write` and `Edit` calls, every MCP
call and result, tools crank-mem has no rule for, background-command notices, skill and command copies,
compaction summaries, thinking and images. Agents' reports, messages and replies can quote command
output and file text, and they are kept as written; redaction of secrets is the only filter on that
text, and it does not catch a secret with no recognisable shape. `digest on`, `init` with digests on,
`session-text on` and `upgrade` print this. A person's run records in `session_text_announced` that
you were told, so `upgrade` says it once for each project; the daemon's run prints and records nothing, and an
agent's run prints for the model and records nothing, except that a Codex agent's shell reads as a person's (ADR 0012).
Only `"session_text": false` in `config.local.json` turns the capture off, and a `config.local.json` that exists
but does not parse reads as off. A copy of the project folder or a backup of it also holds `sessions.db`,
and `purge` does not reach those copies.

Digests run the unmodified `claude` binary on your own Claude login; any other credential stops them until `crank-mem digest resume`.
The run gets only `HOME`, `USER`, `PATH`, `TMPDIR` and
`CLAUDE_CODE_MAX_RETRIES=0` from the environment, and no tools, hooks or MCP
servers (ADR 0008). `crank-mem stats` shows the month's digest cost at list
price. Codex sessions are not digested.

Nothing asks the agent to keep memory, whether digests run or not (ADR 0010).

A session still running is digested too: the daemon digests a live session 2
hours after it first sees it, then 2 hours after each digest of it, so a long
session reaches memory before it ends.

A digest also proposes cerebrum bullets and flags earlier observations
the session showed to be wrong or replaced. Search, session start and file
history leave flagged observations out; `crank-mem search --stale` includes
them, and `crank-mem get` shows the flag.

Git decides when a cited file has changed, never a file's modification time, so
a fresh clone reads no citation as modified. At session start a bullet that
cites a file changed in the working tree or in a commit since the bullet's
`@sha` (or, with none, the last commit at its date) ends with
`[cited file modified since this note; check: <path>]`, one that cites a
renamed file ends with `[cited file moved: <new path>]`, and one that cites a file
no longer on disk ends with `[cited file missing: <path>]`. A hook asks git
about at most 8 commits and for at most 300 ms, and a clone too shallow to hold
the bullet's commit shows no tag. The history `post-read` shows for a file
ends `[file changed since]` in its header when git shows the file changed or
renamed since the newest observation listed, and it follows renames, so a file
shows the history stored under its old path.

After a digest, consolidation runs when
something waits for it, at most once every 2 hours per project. It waits while the project's `.crank/cerebrum.md` is still unimported, and holds back preference edits while `~/.crank/preferences.md` is, until `upgrade` moves each file. When a digest
lands inside that window, the daemon stays up and runs the consolidation once
the window passes, with no further session needed. It reads
the project's bullets, up to 20 pending proposals, up to 20 stale flags not yet
reviewed, and the bullets whose cited files git shows changed or moved since the last consolidation
that succeeded (before one, since the bullet's own commit or date) and, until the first one succeeds,
those citing a missing file. A second `claude -p` run checks them against the code with
read-only `Read`, `Grep` and `Glob` tools over the project, under deny rules
that keep the files crank-mem never indexes out of reach (ADR 0011). It
accepts or rejects each proposal, confirms or clears each flag, and edits
the bullets in `memory.db`, skipping any added bullet that would take the cerebrum past 150
lines or 3,000 tokens. A bullet it removes or replaces stays in `memory.db` with its
reason and is never injected or searched; no command lists, adds or changes a bullet by hand.
`crank-mem search` finds the live bullets, and `crank-mem get` opens one by its `#b<id>`; a session-text passage opens by its `#t<id>`.

The same run keeps the user's own preferences in `~/.crank/preferences.db`
(`$CRANK_HOME`), one store for every project in that home: an edit that names the
`user preferences` heading, or one of its bullets, writes there. An add or replace there must name a pending proposal
sent to that run and is skipped otherwise, while a remove needs none; a bullet it removes or replaces stays
with its reason, as in `memory.db`. Session start and subagent start show
those bullets first, under `### User Preferences`, ahead of the project's
`### Project Conventions`; `crank-mem search` finds them as `#u<id>`. The store never enters a repository, so a second
machine's home holds none of it until consolidation there writes its own.

Once a day, after a digest, crank-mem snapshots `memory.db` into
`.crank/backups/memory/` and `preferences.db` into `~/.crank/backups/preferences/`, and keeps the newest 7 daily snapshots
of each. `crank-mem restore-memory` puts one back, and `crank-mem restore-memory --user` does the same for the preferences.

The same daily pass deletes observations flagged stale more than 90 days ago,
so a flag left standing for 90 days ends that observation's retention.

### What gets indexed

Every indexable file goes into `.crank/code.db`, with no cap. When the project
root holds `.git`, the file list comes from `git ls-files -co
--exclude-standard`, so gitignored files stay out. Submodule contents are not
indexed. A write to a gitignored file is recorded by the write hook and
dropped again at the next session start. When the root has no `.git`, or git
fails, a sorted directory walk is used instead, and it does not read
`.gitignore`. That includes a project initialized in a subdirectory of a repo,
such as `packages/web` in a monorepo: it also gets no churn ranking.

Session start and each write record a file's description and token count at
once. The daemon then parses the files that await a parse, up to 256 KiB each
and at most 5,000 calls per file, in this order: files an agent wrote, most
writes first (the 100 most recently written keep their count), the 100 files
changed most often in the last 300 commits, not counting commits that touch
more than 50 files, then source code,
with anything under `deps_src`, `third_party`, `vendor`, `external`,
`node_modules`, `resources`, `assets`, `static` or `public` last. crank-mem
recomputes the churn list only when HEAD moves, and a written file stays
pinned until it shows up in it. `crank-mem anatomy` opens with the 25 most
active of these files, and `crank-mem stats` counts every file and every file
still awaiting a parse.

### Debugging

Hooks are advisory-only and silent by design. Their stderr reaches only the
terminal, never the model, so a failing hook leaves no record in the project.
Turn on a per-run JSONL trace when something looks wrong:

```sh
CRANK_DEBUG=1                      # one session, no config edit
# or "debug": true in .crank/config.json, for every session
```

Either writes `.crank/debug.log` — one record per hook run:

```json
{"ts":"…","hook":"post-write","ms":5,"ok":true,"events":[
  {"event":"reindex","tool":"Write","paths":["src/app.ts"],"deletes":0,"skipped":[]}]}
```

`ok:false` carries the full stack. Useful events: `graph-refresh` (changed/added/
removed/partial counts), `injected` (bytes vs. budget, plus estimated tokens), `reindex`
(the paths a write recorded in `code.db`, and the ones it skipped), `graph-skip` and
`graph-failed` (the store was left as it was, with the reason), `lock-timeout` (contention on a
lock file), `walk-fallback` (git listing failed, so the directory walk ran),
`churn-skipped` (no churn list, for example before the first commit).

`CRANK_DEBUG=0` forces it off. The log is gitignored, capped at 1 MB then
restarted, never contains sensitive paths, and can never fail a session — a
write error is swallowed like any other advisory failure.

## For development

### From a clone

```sh
git clone <this repo> ~/GitHub/crank-mem
ln -s ~/GitHub/crank-mem/bin/crank-mem ~/.local/bin/crank-mem
crank-mem setup          # once per machine: packages, the dashboard build and the local search model
cd <your project> && crank-mem init
```

`setup` installs the clone's packages, then the `dashboard/` packages, builds
the dashboard into `dashboard/dist/` and stamps the build with the clone's
version, then downloads the search model.

Projects initialized from a clone record the clone, not `~/.crank/current`.
To update, `git pull` in the clone, then `crank-mem upgrade --all`. In a clone
`upgrade` also installs the clone's packages and rebuilds the dashboard when
its build stamp is not the clone's version; a failed build prints a warning
and the upgrade goes on. `self-install` and `self-uninstall` refuse to run
from a clone.

### Checks

- `bun test` — the whole suite; it needs `crank-mem setup` run once on the
  machine, since some tests read the real search model and the
  `dashboard/node_modules` it installs
- `bun run typecheck` — `tsc` over the CLI and the dashboard
- `bun run format:check` — oxfmt; `bun run format` rewrites
- `bun run lint:health` — knip (dead code, `knip.json`) then fallow
  (cognitive complexity over 15, `.fallowrc.json`); the release `check` job
  and `scripts/release.ts` run it

Run the full suite as `caffeinate -i bun run test`: four parallel workers,
then the `*.serial.test.ts` files. `docs/testing-load.md` holds the baseline
and how to read a timeout under load.

### Dashboard build

The page is a Vite + React package in `dashboard/`, the one built part.
`cd dashboard && bun run build` empties `dashboard/dist/` and drops its
`.crank-version` stamp, so `crank-mem dashboard` refuses until
`crank-mem setup` or `crank-mem upgrade` restamps it. Hooks import only
`node:` modules. Three packages each load only when a command needs them:
`@huggingface/transformers` for search by meaning, and `web-tree-sitter` with
`@vscode/tree-sitter-wasm` for `outline` and `unfold`.

### Releasing

A `v*` tag push runs `.github/workflows/release.yml`, which checks the tag
against `package.json`, packs the release, smoke-installs it on Linux and
macOS and publishes the GitHub Release. The steps are in `docs/releasing.md`.

See `docs/adr/` for probe-verified agent behavior this design rests on.
