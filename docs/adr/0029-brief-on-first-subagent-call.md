# 0029 — The subagent brief arrives on the subagent's first tool call, not through the Agent call (probe-verified)

Date: 2026-12-16. Status: accepted. Supersedes the brief's channel in ADRs 0026 and 0027.

## Context

ADR 0027 shipped the brief as a PreToolUse hook on Claude's `Agent` tool that appends the brief
to the subagent's prompt through `updatedInput`, a channel ADR 0026 probed under `claude -p` in
its default permission mode. In auto mode, spawning subagents began to fail: a batch of six
`Agent` calls came back `Not run`, the parent re-issued five, and one never ran.

## Versions

- Claude Code 2.1.350, model alias `haiku`, claude.ai login.
- macOS (Darwin 27.2.0).

The probe project, hook scripts and logs lived in a scratch directory outside the repo.

## Method

A scratch git project holding a `README.md`, with a `.claude/settings.local.json` swapped per run.
Each run, from the project directory:

```sh
env -i HOME="$HOME" USER="$USER" TMPDIR="$TMPDIR" PATH="$PATH" \
  claude -p --model haiku --permission-mode auto --setting-sources project,local \
  --strict-mcp-config --output-format json "<prompt>" </dev/null
```

1. A PreToolUse hook on `Agent` that returns the payload's whole `tool_input` with `prompt`
   suffixed by a note naming a nonce, as `pre-agent.ts` did; the prompt asks for one subagent
   that lists every ticket string it was shown, and to quote any refusal verbatim.
2. The same, with the prompt telling the model to re-issue the call if auto mode asks.
3. Logging hooks on PreToolUse `Agent`, `SubagentStart` and PostToolUse `Read`; the PostToolUse
   hook returns `additionalContext` with a second nonce when the payload has an `agent_id`.
4. Logging hooks on PreToolUse and PostToolUse with matcher `*` that, for a payload with an
   `agent_id`, read `<transcript_path without .jsonl>/subagents/agent-<agent_id>.jsonl`.
5. A PostToolUse hook with matcher `*` that copies that file at a subagent's first tool call;
   the prompt asks for one `Agent` call with `subagent_type` `fork`.

## Findings

1. **Auto mode refuses an `Agent` call a hook rewrote.** The call is denied with
   `auto_mode_unchecked: "no_verdict"` and this result: "The server-side auto mode classifier
   gave no verdict for Agent: a hook changed this call's input after auto mode reviewed it, so
   the review does not cover what would run. … In your next response, issue the Agent call once
   more with exactly that input so auto mode reviews it. Put nothing else in that response but
   other calls whose denial quoted an input like this one." The result quotes the whole
   rewritten input, so the parent sees the brief.
2. **The parent may refuse to re-issue.** In run 1 the model did not resend the call, because
   the input held a note the user had not written, and the spawn never ran.
3. **A re-issued call runs, and the subagent gets the note once.** In run 2 the hook appended
   the note to the re-issued prompt a second time, and the subagent's first record still held it
   once.
4. **SubagentStart still carries no prompt and no `tool_use_id`.** Its keys: `agent_id`,
   `agent_type`, `cwd`, `hook_event_name`, `prompt_id`, `session_id`, `transcript_path`.
5. **A subagent's tool payloads carry `agent_id` and `agent_type`, and `transcript_path` is the
   parent session's.** There is no `agent_transcript_path`.
6. **PostToolUse `additionalContext` on a subagent's call reaches that subagent only.** The
   subagent reported the second nonce; the parent answered `NONE`.
7. **The subagent's transcript holds its prompt by its first tool call.** At the PreToolUse of
   the subagent's first `Read`, `subagents/agent-<agent_id>.jsonl` existed and its first
   `type: "user"` record was the prompt, as a string. Later user records hold
   `<system-reminder>` text, and an `api-request-blob` record joins the coordinator's copied
   background, the prompt and the reminders as text blocks. A subagent's last call is
   `SubagentHandback`, which fires both hooks.
8. **A fork's transcript starts with the parent's `Agent` call.** Its first message record is an
   `assistant` record whose `tool_use` input holds the fork's `prompt`; the next is a user record
   with that call's `tool_result` and a `<fork-boilerplate>` text ending `Your directive:` and
   the prompt. Its meta file has `"agentType":"fork"`.
9. **Not probed:** PreToolUse `additionalContext` on a subagent's own call.

## Decision

- **The brief moves to `src/hooks/subagent-brief.ts`, PostToolUse with matcher `*`.** On a
  subagent's first tool call that returns, other than `SubagentHandback`, it reads the subagent's
  task from the first message record of its transcript (the user record's text, or for a fork
  the inherited `Agent` call's `prompt`), and returns the brief as `additionalContext`. `user-state.ts` → `claimBrief`
  creates a per-subagent mark exclusively, so parallel first calls deliver it once.
- **No crank hook rewrites a tool call.** `pre-agent.ts` and `hook-io.ts` →
  `emitUpdatedInput` are gone, and `init` and `upgrade` remove the retired entry from the
  settings file they wire.
- **The brief has one path in every permission mode**, so a measurement of it describes what
  every subagent got.

## Consequences

- The brief arrives after the subagent's first step, not before it. ADR 0027's replay reading
  measured delivery at spawn; `scripts/push-replay.ts` now fires the brief after the subagent's
  first returned call, so a new run measures the shipped timing.
- A failed first call fires PostToolUseFailure, not PostToolUse, so the brief waits for the
  first call that returns.
- The hook runs on every Claude tool call, the main agent's included, and exits at once on a
  payload without `agent_id` (about 20 ms, the same as a script that only reads stdin).
- A subagent whose first call is a Read of a file the brief covers sees that file's history
  twice in one result: from `post-read.ts` and from the brief.
- `brief-push` usage lines carry `skip: "no-prompt"` when the subagent's transcript cannot be
  read or holds no user text.

## Re-probe method

Run the Method's five configurations. Finding 1 holds while run 1 reports a denial naming a hook
that changed the input; findings 7 and 8 hold while the run 4 log shows the prompt at the
subagent's first PreToolUse and the run 5 copy starts with the `Agent` call.
