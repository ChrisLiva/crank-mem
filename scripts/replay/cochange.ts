// Co-change partners as the code graph held them at a past moment: the rule of
// src/hooks/lib/activity.ts over the CHURN_COMMITS commits made before that moment, so a replay
// never learns a partner from the commit the replayed session went on to make.

import {
  CHURN_BULK_FILES,
  CHURN_COMMITS,
  cochangeRows,
  runGit,
} from "../../src/hooks/lib/activity.ts";

/** Enough history for a replay that reaches back a few hundred commits before its first session. */
const LOG_COMMITS = 3000;
const LOG_TIMEOUT_MS = 30_000;

type Commit = { ms: number; files: string[] };

export class CochangeHistory {
  private readonly commits: Commit[];
  private readonly indexed: (rel: string) => boolean;
  private memo = new Map<number, Map<string, { path: string; shared: number }[]>>();

  constructor(root: string, indexed: (rel: string) => boolean) {
    this.indexed = indexed;
    // One \x1e record per commit: its unix time, then "\0\n" and NUL-separated paths, newest first.
    const log = runGit(
      root,
      ["log", `-n${LOG_COMMITS}`, "-z", "--name-only", "--format=%x1e%ct"],
      LOG_TIMEOUT_MS,
    );
    this.commits =
      "error" in log
        ? []
        : log.stdout
            .split("\x1e")
            .filter(Boolean)
            .map((record) => {
              const [head, ...paths] = record.split("\0").map((p) => p.replace(/^\n/, ""));
              return { ms: Number(head) * 1000, files: paths.filter(Boolean) };
            });
  }

  /** `rel`'s partners from the CHURN_COMMITS commits before `ms`, as `changesWith` would have answered then. */
  partnersAt(rel: string, ms: number): { path: string; shared: number }[] {
    const start = this.commits.findIndex((c) => c.ms < ms);
    if (start === -1) return [];
    let rows = this.memo.get(start);
    if (rows === undefined) {
      rows = new Map();
      const window = this.commits
        .slice(start, start + CHURN_COMMITS)
        .filter((c) => c.files.length <= CHURN_BULK_FILES)
        .map((c) => c.files.filter(this.indexed));
      for (const row of cochangeRows(window)) {
        const list = rows.get(row.path) ?? [];
        list.push({ path: row.partner, shared: row.shared });
        rows.set(row.path, list);
      }
      this.memo.set(start, rows);
    }
    return rows.get(rel) ?? [];
  }
}
