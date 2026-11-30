import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type * as sqlite from "node:sqlite";
import { readRepoHead, runGit } from "./activity.ts";
import { readCodeDb } from "./code-db.ts";
import { CRANK_DIR, isProjectId, loadConfig, readJsonObject, type CrankConfig } from "./config.ts";
import { gitEntry } from "./owner.ts";
import { crankHome, ensureCrankHome } from "./user-state.ts";

// A project's id: the first-parent root commit of its repository, so every clone of one repo
// shares it, plus the install's path under the repo top for a nested install.

// `config.ts` holds the check, since `loadConfig` applies it and this module imports `owner.ts`.
/** @public */
export { isProjectId };

const COMMIT = /^[0-9a-f]{7,40}$/;
// A first-parent walk to the root costs more than a churn probe on a long history.
const ROOT_TIMEOUT_MS = 5000;

/**
 * A commit hash as git prints it, full or abbreviated; the one check before a commit reaches git.
 * @public
 */
export function isCommit(s: unknown): s is string {
  return typeof s === "string" && COMMIT.test(s);
}

/** True when `root` or a directory above it holds a `.git` entry. */
export function insideGitRepo(root: string): boolean {
  for (let dir = path.resolve(root); ; dir = path.dirname(dir)) {
    if (gitEntry(dir) !== null) return true;
    if (path.dirname(dir) === dir) return false;
  }
}

/** The id `root` should carry, or why git cannot give one; a directory outside any repo gets a random id. */
export function computeProjectId(
  root: string,
): { id: string; localOnly: boolean } | { unavailable: string } {
  if (!insideGitRepo(root)) return { id: crypto.randomUUID(), localOnly: true };
  const shallow = runGit(root, ["rev-parse", "--is-shallow-repository"]);
  if ("error" in shallow) return { unavailable: "git failed" };
  if (shallow.stdout.trim() === "true") return { unavailable: "shallow clone" };
  const roots = runGit(
    root,
    ["rev-list", "--max-parents=0", "--first-parent", "HEAD"],
    ROOT_TIMEOUT_MS,
  );
  if ("error" in roots)
    return { unavailable: roots.error.startsWith("exit") ? "no commits yet" : "git failed" };
  const sha = roots.stdout.trim().split("\n")[0] ?? "";
  if (!isCommit(sha)) return { unavailable: "git failed" };
  const prefix = runGit(root, ["rev-parse", "--show-prefix"]);
  if ("error" in prefix) return { unavailable: "git failed" };
  const rel = prefix.stdout.trim().replace(/\/$/, "");
  const id = rel ? `${sha}:${rel}` : sha;
  return isProjectId(id) ? { id, localOnly: false } : { unavailable: "path holds a colon" };
}

const IDENTITY_HEAD = "identity.head";

/**
 * True when the project has no id, `code.db` holds a repository HEAD, and that HEAD is not the one the
 * last id attempt saw: a commit has landed since, so computing the id may now succeed. Reads only,
 * so the daemon can ask it without spawning git.
 */
export function identityDue(root: string, config?: CrankConfig): boolean {
  if ((config ?? loadConfig(path.join(root, CRANK_DIR))).id !== "") return false;
  return readCodeDb(root, (db) => {
    if (!db) return false;
    const head = readRepoHead(db);
    return head !== undefined && head !== identityHead(db);
  });
}

function identityHead(db: sqlite.DatabaseSync): string | undefined {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(IDENTITY_HEAD) as
    | { value: string }
    | undefined;
  return row?.value;
}

/** Records the repository HEAD an id attempt ran at, so `identityDue` waits for the next commit. */
export function recordIdentityHead(db: sqlite.DatabaseSync): void {
  const head = readRepoHead(db);
  if (head === undefined) return;
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(IDENTITY_HEAD, head);
}

export const USER_FILE = "user.json";

function readUserId(file: string): string | null {
  const id = readJsonObject(file)?.id;
  return isProjectId(id) ? id : null;
}

/**
 * This user's id, kept in `<crank home>/user.json`. A missing file is created by writing a temp
 * file and hard-linking it into place, so racing callers all read back the one id that won. Null
 * when a filesystem error (a read-only or unwritable home: EACCES, EPERM, EROFS, a full disk)
 * stops the read or create: an id is never worth failing the caller for. Any other error is a bug
 * and propagates.
 */
export function localUserId(): string | null {
  try {
    const file = path.join(ensureCrankHome(), USER_FILE);
    const found = readUserId(file);
    if (found !== null) return found;
    const temp = path.join(crankHome(), `${USER_FILE}.${process.pid}.${crypto.randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temp, JSON.stringify({ id: crypto.randomUUID() }), { flag: "wx" });
      fs.linkSync(temp, file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    } finally {
      fs.rmSync(temp, { force: true });
    }
    return readUserId(file);
  } catch (err) {
    if (typeof (err as NodeJS.ErrnoException).code === "string") return null;
    throw err;
  }
}
