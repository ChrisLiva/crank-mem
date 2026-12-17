import type * as sqlite from "node:sqlite";
import { runGit, writeRepoHead } from "./activity.ts";
import { insideGitRepo, isCommit } from "./identity.ts";

// What changed in a project since a commit, under one budget shared by every call of a hook run.

/** The one slice of wall time, the number of distinct commits a run may ask git about, and how long one git call may take. */
export type GitBudget = { deadlineMs: number; commitsLeft: number; perCallMs: number };

export type Change = { kind: "modified" } | { kind: "moved"; to: string };

const HOOK_GIT_BUDGET_MS = 300;
const HOOK_GIT_COMMITS = 8;
const GIT_CALL_MS = 500;

/** The commit checked out at `dir`, or null outside git or before the first commit. */
export function headCommit(dir: string): string | null {
  const run = runGit(dir, ["rev-parse", "HEAD"]);
  if ("error" in run) return null;
  const sha = run.stdout.trim();
  return isCommit(sha) ? sha : null;
}

/**
 * Records the commit checked out at `root` in code.db, whenever a repository sits at or above it, so
 * a nested install has a HEAD too. Leaves the record as it is outside git, before the first commit
 * and when git fails.
 */
export function recordRepoHead(db: sqlite.DatabaseSync, root: string): void {
  if (!insideGitRepo(root)) return;
  const head = headCommit(root);
  if (head !== null) writeRepoHead(db, head);
}

export function hookBudget(): GitBudget {
  return {
    deadlineMs: Date.now() + HOOK_GIT_BUDGET_MS,
    commitsLeft: HOOK_GIT_COMMITS,
    perCallMs: GIT_CALL_MS,
  };
}

// A diff of a large working tree can take seconds; 30 s still ends a git that hangs.
const UNCAPPED_CALL_MS = 30_000;

/** A fresh budget with no deadline and no commit cap, for the daemon's jobs. */
export function uncappedBudget(): GitBudget {
  return {
    deadlineMs: Number.POSITIVE_INFINITY,
    commitsLeft: Number.POSITIVE_INFINITY,
    perCallMs: UNCAPPED_CALL_MS,
  };
}

// One memo per budget object, so an out-of-budget answer never reaches a fresh budget. Only
// answers git gave are kept; a call that could not finish spends the budget instead.
const memos = new WeakMap<GitBudget, Map<string, unknown>>();

function memoOf(budget: GitBudget): Map<string, unknown> {
  let memo = memos.get(budget);
  if (!memo) memos.set(budget, (memo = new Map()));
  return memo;
}

function callMs(budget: GitBudget): number {
  return Math.min(budget.perCallMs, budget.deadlineMs - Date.now());
}

/** A git call that could not finish (timeout, no binary, output over the buffer) ends the budget's git use. */
function spend(budget: GitBudget): null {
  budget.deadlineMs = Number.NEGATIVE_INFINITY;
  return null;
}

/** `--name-status -z` output: `<status>\0<path>\0`, and `R<score>\0<from>\0<to>\0` for a rename or copy. */
function parseNameStatus(out: string): Map<string, Change> {
  const changes = new Map<string, Change>();
  const fields = out.split("\0");
  for (let i = 0; i + 1 < fields.length;) {
    const status = fields[i]!;
    if (status.startsWith("R")) {
      const to = fields[i + 2];
      if (to !== undefined) changes.set(fields[i + 1]!, { kind: "moved", to });
      i += 3;
    } else {
      changes.set(fields[i + 1]!, { kind: "modified" });
      i += status.startsWith("C") ? 3 : 2;
    }
  }
  return changes;
}

/**
 * The tracked files that differ between commit `sha` and the working tree, by project-relative
 * path. `null` when the budget is spent, git times out or `sha` is not a commit name; `"unknown"`
 * when git does not have the commit. An untracked file is not listed, and a rename shows as
 * `moved` only when both of its sides are visible to `git diff`.
 */
export function changesSince(
  root: string,
  sha: string,
  budget: GitBudget,
): Map<string, Change> | "unknown" | null {
  if (!isCommit(sha)) return null;
  const memo = memoOf(budget);
  const key = `${root}\0${sha}`;
  if (memo.has(key)) return memo.get(key) as Map<string, Change> | "unknown";
  if (budget.commitsLeft <= 0 || callMs(budget) <= 0) return null;
  budget.commitsLeft -= 1;
  const known = runGit(root, ["cat-file", "-e", `${sha}^{commit}`], callMs(budget));
  if ("error" in known) {
    if (!known.error.startsWith("exit ")) return spend(budget);
    memo.set(key, "unknown");
    return "unknown";
  }
  const ms = callMs(budget);
  if (ms <= 0) return null;
  const diff = runGit(root, ["diff", "--name-status", "-z", "-M", "--relative", sha], ms);
  if ("error" in diff) return diff.error.startsWith("exit ") ? null : spend(budget);
  const changes = parseNameStatus(diff.stdout);
  memo.set(key, changes);
  return changes;
}

/**
 * The newest first-parent commit of HEAD at or before `ms`, or null when there is none or git
 * does not answer in time. The date floors to whole seconds, as git's `--before` reads them.
 */
export function commitAtOrBefore(root: string, ms: number, budget: GitBudget): string | null {
  if (!Number.isFinite(ms)) return null;
  const before = new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");
  const memo = memoOf(budget);
  const key = `before\0${root}\0${before}`;
  if (memo.has(key)) return memo.get(key) as string | null;
  const limit = callMs(budget);
  if (limit <= 0) return null;
  const run = runGit(
    root,
    ["rev-list", "-1", "--first-parent", `--before=${before}`, "HEAD"],
    limit,
  );
  if ("error" in run) {
    if (!run.error.startsWith("exit ")) return spend(budget);
    memo.set(key, null);
    return null;
  }
  const sha = run.stdout.trim();
  const found = isCommit(sha) ? sha : null;
  memo.set(key, found);
  return found;
}
