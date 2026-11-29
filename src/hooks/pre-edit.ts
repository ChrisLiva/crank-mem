import { readStdin, parsePayload, projectContext, runAdvisoryHook } from "./lib/hook-io.ts";

// PreToolUse hook on Claude's Edit and Write and Codex's apply_patch (ADR 0019).
// Silent for now: it finds the project and emits nothing.
// Advisory-only: every path exits 0.

async function main(): Promise<void> {
  const payload = parsePayload(await readStdin());
  if (!payload) return;
  if (!projectContext(payload)) return;
}

await runAdvisoryHook("pre-edit", main);
