import * as crypto from "node:crypto";
import * as path from "node:path";
import { runGit } from "./activity.ts";
import { isProjectId } from "./config.ts";
import { gitEntry } from "./owner.ts";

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

function insideGitRepo(root: string): boolean {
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
