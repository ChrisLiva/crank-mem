import * as fs from "node:fs";
import * as path from "node:path";
import { bulletSha, ISO_DATE } from "./bullets.ts";
import { CEREBRUM_FILE, cerebrumLinks } from "./cerebrum-files.ts";
import { readCodeDb } from "./code-db.ts";
import { CRANK_DIR } from "./config.ts";
import { changesSince, commitAtOrBefore, type GitBudget } from "./git-changes.ts";
import { readStoreSync } from "./memory.ts";
import { linkedProjects, resolveProject } from "./registry.ts";

/** The linked projects a checker may consult. */
type Links = () => { name: string; root: string }[];

export interface CitationCheck {
  /**
   * The files `text` cites that are missing, modified or moved, each once. The anchor commit is
   * `base` when given, else the `@sha` the text carries, else the commit at the end of the text's
   * latest date in the cited file's own project; with no anchor, or no answer from git, nothing
   * is modified or moved.
   */
  status(
    text: string,
    base: string | null,
  ): { missing: string[]; modified: string[]; moved: { from: string; to: string }[] };
}

/** A project's file paths from its `code.db`, read on the first lookup; none when the store is absent. */
interface Placement {
  root: string;
  has(rel: string): boolean;
  /** The paths whose basename is `name`. */
  named(name: string): string[];
}

function placement(root: string): Placement {
  let known: { paths: Set<string>; byName: Map<string, string[]> } | undefined;
  const load = () =>
    (known ??= (() => {
      const rows = readCodeDb(root, (db) =>
        db ? (db.prepare("SELECT path FROM files").all() as { path: string }[]) : [],
      );
      return { paths: new Set(rows.map((r) => r.path)), byName: basenameIndex(rows) };
    })());
  return {
    root,
    has: (rel) => load().paths.has(rel),
    named: (name) => load().byName.get(name) ?? [],
  };
}

/**
 * Linked projects' placements: `links` listed on the first lookup, each `code.db` opened on the
 * first citation that resolves in it, for read only. A name on the cerebrum's links line resolves
 * first through its id and the registry, so a project renamed since the line was written is found;
 * a name the line lacks, or holds with an id that matches nothing, resolves through `links`.
 */
interface LinkedPlacements {
  rootOf(name: string): string | undefined;
  at(root: string): Placement;
}

function linkedPlacements(links: Links, cerebrum: string): LinkedPlacements {
  let roots: Map<string, string> | undefined;
  let line: Map<string, string | null> | undefined;
  const placements = new Map<string, Placement>();
  const viaLine = (name: string): string | undefined => {
    line ??= new Map(cerebrumLinks(readText(cerebrum)).map((l) => [l.name, l.id]));
    const id = line.get(name);
    return id === undefined ? undefined : (resolveProject({ name, id }) ?? undefined);
  };
  return {
    rootOf: (name) =>
      viaLine(name) ?? (roots ??= new Map(links().map((p) => [p.name, p.root]))).get(name),
    at: (root) => {
      let linked = placements.get(root);
      if (!linked) placements.set(root, (linked = placement(root)));
      return linked;
    },
  };
}

function readText(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/**
 * A checker of the files a text cites. Missing: a cited file not on disk and not renamed. Modified
 * or moved: `git diff` between the anchor commit and the working tree lists the file as changed or
 * renamed, asked under `budget` (null asks git nothing, so only `missing` is answered). `code.db`
 * only places a cited name: its rows may be stale, so the disk alone answers whether the file
 * exists.
 *
 * A basename resolves by a unique suffix match against the project's `code.db` files, because agents cite
 * `geometry.py` far more often than its full path. An unresolved basename is never checked:
 * `code.db` omits unindexable files, and a dotted symbol such as
 * `fs.statSync` reads the same.
 *
 * A citation whose first segment names a linked project, where `home.root` holds no entry of that
 * name, resolves in that project with the segment stripped under `resolve`, and is skipped under
 * `ignore`. The policy defaults to resolving the home store's links. A bullet's `@sha` and the
 * `base` commit anchor home citations only; a linked citation anchors at the commit its latest date
 * falls on in the linked repo.
 */
export function citationCheck(
  home: { root: string },
  budget: GitBudget | null,
  linked: { resolve: Links } | { ignore: Links } = { resolve: () => storeLinks(home.root) },
): CitationCheck {
  const resolve = "resolve" in linked;
  const placements = linkedPlacements(
    resolve ? linked.resolve : linked.ignore,
    path.join(home.root, CRANK_DIR, CEREBRUM_FILE),
  );
  const own = placement(home.root);
  return {
    status(text, base) {
      const sha = base ?? bulletSha(text);
      const endMs = latestDateEnd(text);
      const changesIn = (root: string) => {
        const anchor =
          (root === home.root ? sha : null) ??
          (budget && endMs !== null ? commitAtOrBefore(root, endMs, budget) : null);
        return budget && anchor ? changesSince(root, anchor, budget) : null;
      };
      const missing = new Set<string>();
      const modified = new Set<string>();
      const moved = new Map<string, string>();
      for (const rel of fileCitations(text)) {
        const found = locate(rel, own, placements, resolve);
        if (!found) continue;
        const change = changesIn(found.at.root);
        const verdict = change instanceof Map ? change.get(found.file) : undefined;
        if (verdict?.kind === "moved" && verdict.to !== undefined)
          moved.set(rel, found.prefix + verdict.to);
        else if (!fs.existsSync(path.join(found.at.root, found.file))) missing.add(rel);
        else if (verdict?.kind === "modified") modified.add(rel);
      }
      return {
        missing: [...missing],
        modified: [...modified],
        moved: [...moved].map(([from, to]) => ({ from, to })),
      };
    },
  };
}

/** A backticked file citation: a path or basename with an extension, then an optional `:line`. */
const FILE_CITATION = /^([^\s*=:]+\.[A-Za-z]\w*)(?::\d+(?:-\d+)?)?$/;

function basenameIndex(rows: { path: string }[]): Map<string, string[]> {
  const byName = new Map<string, string[]>();
  for (const { path: rel } of rows) {
    const name = path.posix.basename(rel);
    byName.set(name, [...(byName.get(name) ?? []), rel]);
  }
  return byName;
}

/** The end of the latest ISO date in a text, local time, in ms; null without a date. */
function latestDateEnd(text: string): number | null {
  let latest: number | null = null;
  for (const [, y, m, d] of text.matchAll(ISO_DATE)) {
    const end = new Date(Number(y), Number(m) - 1, Number(d) + 1).getTime();
    if (latest === null || end > latest) latest = end;
  }
  return latest;
}

/** Where a citation lives: the project's placement, its path there, and the prefix a linked project's paths carry in a citation. */
interface Located {
  at: Placement;
  file: string;
  prefix: string;
}

/** An entry in `home.root` named like a linked project keeps the citation at home. */
function locate(
  rel: string,
  home: Placement,
  placements: LinkedPlacements,
  resolve: boolean,
): Located | null {
  const slash = rel.indexOf("/");
  const head = rel.slice(0, Math.max(slash, 0));
  const root =
    head && !fs.existsSync(path.join(home.root, head)) ? placements.rootOf(head) : undefined;
  if (root === undefined) return resolveIn(rel, home, "");
  return resolve ? resolveIn(rel.slice(slash + 1), placements.at(root), head + "/") : null;
}

function resolveIn(rel: string, cited: Placement, prefix: string): Located | null {
  const hits = cited.has(rel)
    ? [rel]
    : cited.named(path.posix.basename(rel)).filter((c) => c.endsWith("/" + rel));
  if (hits.length > 1 || (!hits.length && !rel.includes("/"))) return null;
  return { at: cited, file: hits[0] ?? rel, prefix };
}

/**
 * The files a text cites in backticks, as written minus a leading `./` and a
 * `:line` suffix. Spans starting with `-`, `/` or `~` are flags, routes and
 * home paths, and `*` or `=` marks a glob or an assignment, so none of them count.
 */
export function fileCitations(text: string): string[] {
  const cited: string[] = [];
  for (const [, span] of text.matchAll(/`([^`\n]+)`/g)) {
    const match = /^[-/~]/.test(span!) ? null : FILE_CITATION.exec(span!);
    if (match) cited.push(match[1]!.replace(/^\.\//, ""));
  }
  return cited;
}

/** `registry.ts` → `linkedProjects` of the project's store; none when the store cannot be read. */
export function storeLinks(root: string): ReturnType<Links> {
  const links = readStoreSync(root, linkedProjects);
  return links.status === "open" ? links.value : [];
}
