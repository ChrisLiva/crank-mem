# 0019 — Pre-edit hook channels: PreToolUse on Edit, Write and apply_patch (probe-verified)

Date: 2026-11-29. Status: accepted.

## Context

The edit push shows an agent the callers and covering tests of a symbol when its edit touches
that symbol. It replaces the callers line after a symbol lookup, which missed its keep rule
(observation #444). The push needs a hook that runs before the edit lands and whose output the
model reads. ADR 0001 found PreToolUse `additionalContext` model-visible in general and ADR 0009
measured it on Read; no probe had covered an edit, a Claude subagent's edit or Codex's
`apply_patch`.

## Versions

- Claude Code 2.1.332, model alias `haiku`, claude.ai login.
- Codex CLI 0.172.0, model `gpt-5.6-terra`, ChatGPT login. The default model `gpt-6-astra`
  refused a ChatGPT login.
- macOS (Darwin 27.2.0).

The probe projects, hook scripts and logs lived in a scratch directory outside the repo and are
not part of it.

## Method

**Claude.** A scratch git project holds one `app.py` and a `.claude/settings.json` that wires one
script as PreToolUse and PostToolUse on `Edit|Write`. The script appends its stdin to a log and
prints

```json
{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"… ticket PRE<nonce>_START … PRE<nonce>_END"}}
```

with a `POST` nonce for PostToolUse. The run, from the project directory, once with the hooks
wired and once without them as a control:

```sh
env -i HOME="$HOME" USER="$USER" TMPDIR="$TMPDIR" PATH="$PATH" \
  claude -p --model haiku --setting-sources project,local --strict-mcp-config \
  --permission-mode acceptEdits --output-format json \
  "<edit app.py, then list every 'ticket …' string you were shown, or NONE>" \
  --allowedTools Read,Edit,Write </dev/null
```

The prompt comes before the variadic `--allowedTools`. A second run asks a general-purpose
subagent to make the edit. A third pads `additionalContext` to sizes from 400 to 12,000 bytes.
A fourth has the hook grep `app.py` at each event.

**Codex.** The same script wired in the scratch project's `.codex/hooks.json` under a throwaway
`CODEX_HOME` that links the real `auth.json`, so `--trust` writes no project block into the
user's `config.toml`:

```sh
CODEX_HOME=<scratch>/codexhome codex exec -m gpt-5.6-terra -C <project> --trust \
  --dangerously-bypass-hook-trust -s workspace-write --json -o out.txt "<prompt>" </dev/null
```

The nonce text is phrased as a shareable project fact (ADR 0007: Codex refuses "hidden markers").

## Findings

1. **Claude: PreToolUse `additionalContext` reaches the model on `Edit` and on `Write`.** The
   run returned the `PRE` nonce for both calls; the control answered `NONE`. Exit 0 with no
   permission decision is enough.
2. **Claude: the text lands between the tool call and its result.** The session transcript holds
   a `hook_additional_context` attachment (`hookName: PreToolUse:Edit`) after the `tool_use`
   and before the `tool_result`. PostToolUse text lands after the result. The raw API request
   was not captured.
3. **Claude: the file is unmodified when the PreToolUse hook runs.** The hook's grep saw the old
   text at PreToolUse and the new text at PostToolUse.
4. **Claude: a subagent's edit gets the text and its parent does not.** The subagent reported
   both nonces, the parent `NONE`. The payload carries `agent_id` and `agent_type`, as in
   ADR 0009.
5. **Claude: `MultiEdit` does not exist in 2.1.332.** The `stream-json` init tool list holds
   `Edit`, `Write` and `NotebookEdit`.
6. **Claude: the cap is 10,000 characters**, as ADR 0005 found for other events. 9,900 bytes
   arrived whole. 10,001 bytes arrived as a `persisted-output` stub: a 2 KB preview and the
   path of a file holding the rest, which the model then read with Bash.
7. **Claude payloads.** Common keys: `session_id`, `transcript_path`, `cwd`, `prompt_id`,
   `permission_mode`, `effort`, `hook_event_name`, `tool_name`, `tool_use_id`. `Edit` has
   `tool_input` = `{file_path, old_string, new_string, replace_all}` with an absolute
   `file_path`. `Write` has `{file_path, content}` and no old content.
8. **Codex: PreToolUse fires for `apply_patch` and its output reaches the model.** The run
   returned the nonce of a PreToolUse hook matched on `apply_patch`; the control answered
   `NONE`. In the rollout the text is a developer-role message after the call and before its
   `custom_tool_call_output`.
9. **Codex: PreToolUse fires for a patch that then fails to apply**, and its text still reaches
   the model. PostToolUse fires only for a patch that applied.
10. **Codex payload.** `tool_name: "apply_patch"`, `tool_input: {"command": "<patch text>"}`,
    plus `session_id`, `turn_id`, `transcript_path`, `cwd`, `model`, `permission_mode` and
    `tool_use_id`. The patch paths in this run were relative to `cwd`
    (`*** Update File: app.py`), where ADR 0007 finding 14 saw absolute ones. The patch holds
    no file content beyond its hunks.
11. **Not probed:** a size cap on Codex, Codex subagents, an interactive session of either
    agent, and `NotebookEdit`.

## Decision

- **The edit push uses PreToolUse**: `Edit|Write` on Claude and `apply_patch` on Codex, in a
  hook of its own. It emits `additionalContext` only, with no permission decision, so the
  hooks stay advisory-only.
- **`post-write.ts` stays silent.** ADRs 0004 and 0010 are unchanged.
- **The hook reads the file itself** to place the edit, because the file is unmodified at
  PreToolUse and neither `Write` nor `apply_patch` carries the old content.
- **A patch path may be relative or absolute**; the hook resolves a relative one from `cwd`.
- **The push stays far under 10,000 characters**, so no push arrives as a stub.

## Consequences

- A push may precede an edit that fails (Claude's `old_string` not found, a Codex patch that
  does not apply). The agent has then seen the callers and the hook has marked the symbol seen.
- Wiring a new Codex hook changes the hooks file's `trusted_hash` (ADR 0002).
- `MultiEdit` stays in the PostToolUse matcher for older Claude Code versions; the PreToolUse
  matcher does not need it.
- In a linked worktree checkout, the edit push shows only when the file's bytes equal the main
  checkout's parsed file, because `code.db` describes the main checkout.

## Re-probe method

1. Build the scratch project and script as the Method lists them, run the command with and
   without the hooks, and read `result` in the JSON output and the script's stdin log. The
   control must answer `NONE`.
2. For the cap, pad `additionalContext` to 9,900 and 10,001 bytes and look for
   `persisted-output` in the session transcript.
3. For Codex, check `sha256` of the real `~/.codex/config.toml` before and after the run.
