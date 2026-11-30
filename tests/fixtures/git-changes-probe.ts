import { commitAtOrBefore, changesSince, hookBudget } from "../../src/hooks/lib/git-changes.ts";

// Prints the git-changes helpers' answers as JSON, one shared hook budget for the whole run.
// argv: <project root> changes <sha>...   or   <project root> before <epoch ms>
const [root, mode, ...rest] = process.argv.slice(2) as [string, string, ...string[]];
const budget = hookBudget();
const started = Date.now();
const answers =
  mode === "before"
    ? [commitAtOrBefore(root, Number(rest[0]), budget)]
    : rest.map((sha) => {
        const r = changesSince(root, sha, budget);
        return r instanceof Map ? Object.fromEntries(r) : r;
      });
process.stdout.write(JSON.stringify({ answers, elapsedMs: Date.now() - started }));
