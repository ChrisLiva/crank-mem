import * as fs from "node:fs";
import * as path from "node:path";
import type * as sqlite from "node:sqlite";
import { readRepoHead, runGit } from "./activity.ts";
import { isBusy, openCodeDb, readCodeDb } from "./code-db.ts";
import { isCommit } from "./identity.ts";
import { readStoreSync } from "./memory.ts";
import { transaction } from "./transaction.ts";

// The renames table of code.db: every file rename in the history since the oldest commit a digest
// was anchored to, so a path read from stored memory can be followed to the name it has now. The
// graph job fills it; the hooks and the daemon only read `meta` to learn that a fill is due.

/** @public */
export const RENAME_ROWS_CAP = 10_000;

const HEAD_KEY = "renames.head";
const TRIED_KEY = "renames.tried";
const WRITE_BUSY_MS = 2000;
const RENAME_STATUS = /^\n?R\d*$/;

function metaValue(db: sqlite.DatabaseSync, key: string): string | undefined {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row?.value;
}

/**
 * True when the repository HEAD is neither the commit the last fill reached nor the one the last failed
 * fill tried: a commit has landed since. Reads only, so the daemon can ask it without spawning git.
 */
export function renamesDue(root: string): boolean {
  return readCodeDb(root, (db) => {
    if (!db) return false;
    const head = readRepoHead(db);
    return (
      head !== undefined && head !== metaValue(db, HEAD_KEY) && head !== metaValue(db, TRIED_KEY)
    );
  });
}

interface RenameRow {
  sha: string;
  from: string;
  to: string;
}

/** `git log -z --name-status --format=%H` output: `<sha>\0\nR<score>\0<from>\0<to>\0`, the status fields read by position. */
function parseRenames(out: string): RenameRow[] {
  const rows: RenameRow[] = [];
  const fields = out.split("\0");
  let sha = "";
  for (let i = 0; i < fields.length;) {
    const field = fields[i]!;
    if (RENAME_STATUS.test(field)) {
      const from = fields[i + 1];
      const to = fields[i + 2];
      if (from !== undefined && to !== undefined && isCommit(sha)) rows.push({ sha, from, to });
      i += 3;
    } else {
      if (isCommit(field)) sha = field;
      i += 1;
    }
  }
  return rows;
}

/** The shallow boundary: the commits the repository's `shallow` file lists. */
function shallowBoundary(root: string, git: Git): string[] | null {
  const file = git(["rev-parse", "--git-path", "shallow"]);
  if ("error" in file) return null;
  try {
    const text = fs.readFileSync(path.resolve(root, file.stdout.trim()), "utf-8");
    return text.split("\n").filter(isCommit);
  } catch {
    return null;
  }
}

type Git = (args: string[]) => { stdout: string } | { error: string };

/** True when git does not have one of the commits; null when git fails. */
function anyMissing(commits: string[], git: Git): boolean | null {
  let missing = false;
  for (const sha of commits) {
    const known = git(["cat-file", "-e", `${sha}^{commit}`]);
    if ("error" in known) {
      if (!known.error.startsWith("exit ")) return null;
      missing = true;
    }
  }
  return missing;
}

/** The first of `anchors` in `rev-list --topo-order --reverse` order; an anchor `target` cannot reach never shows. Empty when none does, null when git fails. */
function oldestReached(target: string, anchors: string[], git: Git): string[] | null {
  const order = git(["rev-list", "--topo-order", "--reverse", target]);
  if ("error" in order) return null;
  const oldest = order.stdout.split("\n").find((sha) => anchors.some((a) => sha.startsWith(a)));
  return oldest === undefined ? [] : [oldest];
}

/**
 * The commits the log excludes: the one earlier fill's HEAD; else, on a first fill, the oldest
 * anchor `target` reaches; in a shallow repository with an anchor git does not have, the shallow
 * boundary. Empty when there is no anchor, and null when git fails.
 */
function baseCommits(
  root: string,
  target: string,
  last: string | undefined,
  git: Git,
): string[] | null {
  if (last !== undefined && isCommit(last)) return [last];
  const read = readStoreSync(root, (memory) => memory.digestHeads());
  const anchors = read.status === "open" ? read.value.filter(isCommit) : [];
  if (anchors.length === 0) return [];
  const shallow = git(["rev-parse", "--is-shallow-repository"]);
  if ("error" in shallow) return null;
  if (shallow.stdout.trim() === "true") {
    const missing = anyMissing(anchors, git);
    if (missing === null) return null;
    if (missing) return shallowBoundary(root, git);
  }
  return oldestReached(target, anchors, git);
}

/** Each rename between the bases and `target`, oldest commit first; null when git fails or times out, or no anchor is reachable to start from. */
function collect(
  root: string,
  target: string,
  last: string | undefined,
  deadlineMs: number,
): RenameRow[] | null {
  const git: Git = (args) => {
    const ms = deadlineMs - Date.now();
    return ms > 0 ? runGit(root, args, ms) : { error: "ETIMEDOUT" };
  };
  const bases = baseCommits(root, target, last, git);
  if (bases === null) return null;
  if (bases.length === 0) return null;
  const log = git([
    "log",
    "-M",
    "--diff-filter=R",
    "--name-status",
    "-z",
    "--relative",
    "--format=%H",
    "--reverse",
    ...bases.map((sha) => `^${sha}`),
    target,
    "--",
  ]);
  return "error" in log ? null : parseRenames(log.stdout);
}

/**
 * Records the renames since the last fill, or since the oldest anchor on a first fill, up to the
 * repository HEAD, and then `renames.head` as that HEAD, all in one transaction. A fill that git fails
 * or outlasts `deadlineMs`, or that finds no reachable anchor, records the HEAD it tried instead, so
 * only a later HEAD retries and the first fill after a digest lands covers from its oldest anchor.
 * Does nothing when the repository HEAD is already filled or the deadline has passed.
 */
export function fillRenames(root: string, deadlineMs: number): void {
  const state = readCodeDb(root, (db) =>
    db ? { target: readRepoHead(db), last: metaValue(db, HEAD_KEY) } : null,
  );
  const target = state?.target;
  if (!state || target === undefined || !isCommit(target) || target === state.last) return;
  if (deadlineMs - Date.now() <= 0) return;
  const rows = collect(root, target, state.last, deadlineMs);
  const opened = openCodeDb(root, "write", WRITE_BUSY_MS);
  if (opened.status !== "open" || !opened.db) return;
  const db = opened.db;
  try {
    transaction(db, () => {
      // Another fill reached a newer head while git ran.
      if (metaValue(db, HEAD_KEY) !== state.last) return;
      const setMeta = db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
      if (rows === null) {
        setMeta.run(TRIED_KEY, target);
        return;
      }
      const insert = db.prepare(
        "INSERT INTO renames (commit_sha, old_path, new_path) VALUES (?, ?, ?)",
      );
      for (const row of rows) insert.run(row.sha, row.from, row.to);
      db.prepare(
        "DELETE FROM renames WHERE seq NOT IN (SELECT seq FROM renames ORDER BY seq DESC LIMIT ?)",
      ).run(RENAME_ROWS_CAP);
      db.prepare("DELETE FROM meta WHERE key = ?").run(TRIED_KEY);
      setMeta.run(HEAD_KEY, target);
    });
  } catch (err) {
    if (!isBusy(err)) throw err;
  } finally {
    db.close();
  }
}
