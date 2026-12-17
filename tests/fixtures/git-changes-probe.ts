import { commitAtOrBefore, changesSince, hookBudget } from "../../src/hooks/lib/git-changes.ts";

// Prints the git-changes helpers' answers as JSON, one shared budget for the whole run (a hook budget unless PROBE_CALL_MS is set).
// argv: <project root> changes <sha>...   or   <project root> before <epoch ms>
const [root, mode, ...rest] = process.argv.slice(2) as [string, string, ...string[]];
// PROBE_CALL_MS: a budget with no deadline or commit cap and that per-call limit; else one hook budget.
const callMs = Number(process.env.PROBE_CALL_MS);
const budget = Number.isFinite(callMs)
  ? { deadlineMs: Number.POSITIVE_INFINITY, commitsLeft: Number.POSITIVE_INFINITY, perCallMs: callMs }
  : hookBudget();
const started = Date.now();
const answers =
  mode === "before"
    ? [commitAtOrBefore(root, Number(rest[0]), budget)]
    : rest.map((sha) => {
        const r = changesSince(root, sha, budget);
        return r instanceof Map ? Object.fromEntries(r) : r;
      });
process.stdout.write(JSON.stringify({ answers, elapsedMs: Date.now() - started }));
