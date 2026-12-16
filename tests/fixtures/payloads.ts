// Captured hook payloads (live-probed 2026-07-16, Claude Code 2.1.212 /
// Codex 0.144.5). Shapes are real; ids and paths are anonymized. `cwd` is
// patched in by tests.

export function claudeSessionStart(cwd: string): Record<string, unknown> {
  return {
    session_id: "a46b6073-1111-2222-3333-444455556666",
    transcript_path: "/Users/u/.claude/projects/-proj/a46b6073.jsonl",
    cwd,
    hook_event_name: "SessionStart",
    source: "startup",
  };
}

// Codex SessionStart carries no turn_id (ADR 0007, verbatim payload).
export function codexSessionStart(cwd: string): Record<string, unknown> {
  return {
    session_id: "019f6e07-aaaa-bbbb-cccc-ddddeeeeffff",
    transcript_path: "/Users/u/.codex/sessions/2026/10/13/rollout-2026-10-13T11-14-58-019f6e07-aaaa-bbbb-cccc-ddddeeeeffff.jsonl",
    cwd,
    hook_event_name: "SessionStart",
    model: "gpt-5.6-sol",
    permission_mode: "bypassPermissions",
    source: "startup",
  };
}

export function claudeStop(cwd: string, stopHookActive = false): Record<string, unknown> {
  return {
    session_id: "a46b6073-1111-2222-3333-444455556666",
    transcript_path: "/Users/u/.claude/projects/-proj/a46b6073.jsonl",
    cwd,
    hook_event_name: "Stop",
    stop_hook_active: stopHookActive,
  };
}

export function claudePostWrite(cwd: string, filePath: string): Record<string, unknown> {
  return {
    session_id: "a46b6073-1111-2222-3333-444455556666",
    transcript_path: "/Users/u/.claude/projects/-proj/a46b6073.jsonl",
    cwd,
    prompt_id: "73c04d01-1111-2222-3333-444455556666",
    permission_mode: "default",
    effort: { level: "high" },
    hook_event_name: "PostToolUse",
    tool_name: "Write",
    tool_input: { file_path: filePath, content: "..." },
    tool_response: { type: "text", filePath },
    tool_use_id: "toolu_01AAAA",
  };
}

export function claudePostEdit(cwd: string, filePath: string): Record<string, unknown> {
  return {
    ...claudePostWrite(cwd, filePath),
    tool_name: "Edit",
    tool_input: { file_path: filePath, old_string: "a", new_string: "b" },
  };
}

export function codexApplyPatch(cwd: string, patchText: string): Record<string, unknown> {
  return {
    session_id: "019f6e07-aaaa-bbbb-cccc-ddddeeeeffff",
    turn_id: "019f6e07-1111-2222-3333-444455556666",
    transcript_path: "/Users/u/.codex/sessions/019f6e07.jsonl",
    cwd,
    hook_event_name: "PostToolUse",
    model: "gpt-5.6-sol",
    permission_mode: "bypassPermissions",
    tool_name: "apply_patch",
    tool_input: { command: patchText },
    tool_response: "Done",
    tool_use_id: "exec-01",
  };
}

// Live-probed 2026-10-13, Claude Code 2.1.296 (ADR 0007). session_id and
// transcript_path name the parent session.
export function claudeSubagentStart(cwd: string, agentType = "general-purpose"): Record<string, unknown> {
  return {
    session_id: "5195319c-1111-2222-3333-444455556666",
    transcript_path: "/Users/u/.claude/projects/-proj/5195319c.jsonl",
    cwd,
    prompt_id: "1e84aeb8-1111-2222-3333-444455556666",
    agent_id: "aad3ad910b75b309e",
    agent_type: agentType,
    hook_event_name: "SubagentStart",
  };
}

// Live-probed 2026-11-02, Claude Code 2.1.316 (ADR 0009).
export function claudeSessionEnd(cwd: string, transcriptPath: string): Record<string, unknown> {
  return {
    session_id: "7c2e9f14-1111-2222-3333-444455556666",
    transcript_path: transcriptPath,
    cwd,
    scratchpad_dir: "/private/tmp/claude-501/-proj/7c2e9f14-1111-2222-3333-444455556666/scratchpad",
    prompt_id: "b81d3a52-1111-2222-3333-444455556666",
    hook_event_name: "SessionEnd",
    reason: "prompt_input_exit",
  };
}

// Live-probed 2026-11-02, Claude Code 2.1.316 (ADR 0009).
export function claudePostRead(cwd: string, filePath: string, transcriptPath: string, agentId?: string): Record<string, unknown> {
  return {
    session_id: "551be959-1111-2222-3333-444455556666",
    transcript_path: transcriptPath,
    cwd,
    permission_mode: "default",
    ...(agentId !== undefined && { agent_id: agentId, agent_type: "general-purpose" }),
    hook_event_name: "PostToolUse",
    tool_name: "Read",
    tool_input: { file_path: filePath },
    tool_response: { type: "text", file: { filePath, content: "" } },
    tool_use_id: "toolu_01BBBB",
  };
}

// Live-probed 2026-11-02, Claude Code 2.1.316 (ADR 0009).
export function claudePostBash(cwd: string, command: string, transcriptPath: string): Record<string, unknown> {
  return {
    session_id: "551be959-1111-2222-3333-444455556666",
    transcript_path: transcriptPath,
    cwd,
    permission_mode: "default",
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_input: { command, description: "" },
    tool_response: { interrupted: false, isImage: false, noOutputExpected: false, stderr: "", stdout: "" },
    tool_use_id: "toolu_01CCCC",
  };
}

// Live-probed 2026-11-29, Claude Code 2.1.332 (ADR 0019 finding 7). `agentId` marks a subagent's call.
type ClaudePreOpts = { replaceAll?: boolean; transcriptPath?: string; sessionId?: string; agentId?: string };

function claudePreBase(cwd: string, opts: ClaudePreOpts | undefined): Record<string, unknown> {
  return {
    session_id: opts?.sessionId ?? "a46b6073-1111-2222-3333-444455556666",
    transcript_path: opts?.transcriptPath ?? "/Users/u/.claude/projects/-proj/a46b6073.jsonl",
    cwd,
    prompt_id: "73c04d01-1111-2222-3333-444455556666",
    permission_mode: "default",
    effort: { level: "high" },
    ...(opts?.agentId !== undefined && { agent_id: opts.agentId, agent_type: "general-purpose" }),
    hook_event_name: "PreToolUse",
    tool_use_id: "toolu_01DDDD",
  };
}

/** A PreToolUse payload for Claude's Agent tool, with the tool_input keys ADR 0026 records. */
export function claudePreAgent(
  cwd: string,
  prompt: string,
  opts?: ClaudePreOpts,
): Record<string, unknown> {
  return {
    ...claudePreBase(cwd, opts),
    tool_name: "Agent",
    tool_input: {
      description: "Survey the code",
      prompt,
      subagent_type: "Explore",
      run_in_background: false,
    },
  };
}

export function claudePreEdit(
  cwd: string,
  filePath: string,
  oldString: string,
  newString: string,
  opts?: ClaudePreOpts,
): Record<string, unknown> {
  return {
    ...claudePreBase(cwd, opts),
    tool_name: "Edit",
    tool_input: {
      file_path: filePath,
      old_string: oldString,
      new_string: newString,
      replace_all: opts?.replaceAll ?? false,
    },
  };
}

export function claudePreWrite(
  cwd: string,
  filePath: string,
  content: string,
  opts?: ClaudePreOpts,
): Record<string, unknown> {
  return {
    ...claudePreBase(cwd, opts),
    tool_name: "Write",
    tool_input: { file_path: filePath, content },
  };
}

// Live-probed 2026-11-29, Codex (ADR 0019 finding 10). Patch paths are relative to `cwd`.
// `transcriptPath: null` is a Codex run with no rollout file.
export function codexPreApplyPatch(
  cwd: string,
  patchText: string,
  opts?: { sessionId?: string; transcriptPath?: string | null },
): Record<string, unknown> {
  return {
    session_id: opts?.sessionId ?? "019f6e07-aaaa-bbbb-cccc-ddddeeeeffff",
    turn_id: "019f6e07-1111-2222-3333-444455556666",
    transcript_path:
      opts && "transcriptPath" in opts ? opts.transcriptPath : "/Users/u/.codex/sessions/019f6e07.jsonl",
    cwd,
    hook_event_name: "PreToolUse",
    model: "gpt-5.6-sol",
    permission_mode: "bypassPermissions",
    tool_name: "apply_patch",
    tool_input: { command: patchText },
    tool_use_id: "exec-02",
  };
}
