# 0026 — Failed-check and subagent-prompt channels: PostToolUseFailure on Bash, updatedInput on Agent (probe-verified)

Date: 2026-12-15. Status: accepted; the `Agent` channel is superseded by ADR 0029, which found that auto mode refuses an `Agent` call a hook rewrote.

## Context

Two of the proactive pushes the push replay (`scripts/push-replay.ts`) measures need hook channels
no earlier ADR covers. The failure push shows the stored history of the files a failed test,
type-check or lint run names, so it needs a hook that runs after a Bash command fails and whose
output the model reads. The brief push puts the history of the files a subagent's task names into
that subagent's prompt, so it needs a way to reach the subagent before its first turn. ADR 0007
found the SubagentStart payload carries no prompt text.

## Versions

- Claude Code 2.1.347, model alias `haiku` (the payloads report `claude-haiku-5-5`), claude.ai
  login.
- macOS (Darwin 27.2.0).

The probe project, hook script and logs lived in a scratch directory outside the repo and are not
part of it.

## Method

A scratch git project holds a `README.md` and a `fail.sh` that prints `src/app.ts:12 FAIL expected
2` to stdout and `boom` to stderr, then exits 1. A `.claude/settings.local.json`, swapped per run,
wires one script that appends its stdin to a log and prints one of:

- `{"hookSpecificOutput":{"hookEventName":"<event>","additionalContext":"Project note: the ticket for this <x> is <NONCE>."}}`
- for PreToolUse on `Agent`, `updatedInput`: the payload's whole `tool_input` with `prompt`
  suffixed by the same note, with no `permissionDecision`, and in a second run with
  `"permissionDecision":"allow"`.

Each run, from the project directory, then a control with the hooks unwired:

```sh
env -i HOME="$HOME" USER="$USER" TMPDIR="$TMPDIR" PATH="$PATH" \
  claude -p --model haiku --setting-sources project,local --strict-mcp-config \
  --output-format json "<prompt>" --allowedTools <tools> </dev/null
```

The prompts ask the model to run `sh fail.sh` (and, in a second run, `sh fail.sh 2>&1 | tail -5`)
once, or to spawn one general-purpose subagent that lists every ticket string it was shown, and
then to list the ticket strings it was shown, or NONE.

## Findings

1. **A Bash command that exits non-zero fires `PostToolUseFailure`, not `PostToolUse`.** With
   both wired on matcher `Bash`, only the failure hook ran.
2. **`PostToolUseFailure` `additionalContext` reaches the model.** The run answered with the
   failure nonce; the control answered `NONE`. The transcript holds a `hook_additional_context`
   attachment named `PostToolUseFailure:Bash`.
3. **The failure payload carries the output in one `error` string.** Keys: `session_id`,
   `transcript_path`, `cwd`, `prompt_id`, `permission_mode`, `effort`, `model`,
   `context_window`, `hook_event_name`, `tool_name`, `tool_input`, `tool_use_id`, `error`,
   `is_interrupt`, `duration_ms`. `error` is `"Exit code 1\nsrc/app.ts:12 FAIL expected 2\nboom"`:
   the exit code prefix, then stdout and stderr together. There is no `tool_response` and no
   exit-code field.
4. **A failed check piped through `tail` exits 0 and fires `PostToolUse`.** Its
   `tool_response` holds `stdout`, `stderr`, `interrupted`, `isImage` and `noOutputExpected`, and
   no exit code. Its `additionalContext` reached the model.
5. **SubagentStart cannot read the subagent's prompt.** The payload has `agent_id` and
   `agent_type` and no prompt, and when the hook runs the session's `subagents/` folder does not
   exist yet. The `agent-<id>.jsonl` written later starts with the prompt.
6. **`updatedInput` from a PreToolUse hook on `Agent` rewrites the subagent's prompt, with no
   `permissionDecision`.** The subagent reported the nonce and the parent reported `NONE`; the
   control subagent reported `NONE`. The subagent's transcript starts with the suffixed prompt;
   the parent's transcript keeps the original. The tool name is `Agent`, and its `tool_input`
   keys are `description`, `prompt`, `subagent_type` and `run_in_background`. `updatedInput`
   carried the whole `tool_input`.
7. **`permissionDecision: "allow"` changes nothing for `Agent` under `-p`**, which needs no
   approval with or without it. A `permissions.deny` rule on `Agent` removes the tool before
   the hook runs, so the hook cannot override a deny.
8. **PreToolUse `additionalContext` on `Agent` reaches the parent only.**
9. **Not probed:** an interactive session, Codex, a timed-out or interrupted command
   (`is_interrupt`), and `updatedInput` on a background subagent.

## Decision

- **The failure push runs on `PostToolUseFailure` and `PostToolUse`, both on matcher `Bash`**,
  reading the output from `error` on the first and from `tool_response.stdout` and `.stderr`
  on the second, and treating an `error` that starts `Exit code` as a non-zero exit.
- **The brief push, if it ships, runs as PreToolUse on `Agent` and returns `updatedInput`** with
  the whole `tool_input` and no `permissionDecision`, so it never bypasses a permission prompt.

## Consequences

- An `updatedInput` that drops a key of `tool_input` would drop that setting from the spawn, so
  the hook must copy every key it was given.
- The parent's transcript does not show what the subagent was told, so the digest of the
  parent session never records the brief.
- A Bash failure hook also fires for commands that are no check at all (a `grep` with no match
  exits 1), so the push gates on the command (`push-select.ts` → `isFailedCheck`).

## Re-probe method

1. Build the scratch project and script as the Method lists them, run the commands with and
   without the hooks, and read `result` in the JSON output and the script's stdin log. The
   control must answer `NONE`.
2. For the subagent channel, read the first record of the subagent transcript under
   `~/.claude/projects/<scratch>/<session>/subagents/` and the parent's `tool_use` input.
