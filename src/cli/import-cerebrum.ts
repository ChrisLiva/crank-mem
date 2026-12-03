import * as fs from "node:fs";
import * as path from "node:path";
import { redact } from "../daemon/redact.ts";
import type { BulletKind, NewBullet } from "../hooks/lib/bullet-store.ts";
import { ISO_DATE, joinLines, parseBlocks, splitStamp } from "../hooks/lib/bullets.ts";
import {
  ARCHIVE_FILE,
  BACKUPS_DIR,
  CEREBRUM_FILE,
  cerebrumLinks,
  fileStamp,
  linkable,
  PREFERENCES_ARCHIVE_FILE,
  PREFERENCES_BACKUP_DIR,
} from "../hooks/lib/cerebrum-files.ts";
import { runGit } from "../hooks/lib/activity.ts";
import { errorMessage } from "../hooks/lib/config.ts";
import { isCommit } from "../hooks/lib/identity.ts";
import { localDate, openStoreForWrite, readStoreSync } from "../hooks/lib/memory.ts";
import { openPreferencesForWrite } from "../hooks/lib/preferences-store.ts";
import { crankHome, preferencesFile } from "../hooks/lib/user-state.ts";

// `upgrade` moves .crank/cerebrum.md into memory.db: a copy under backups/imported/, one row per
// bullet and one project link per linkable entry of its links line, then the file's deletion. The
// same move takes <crank home>/preferences.md into preferences.db, every bullet a user preference.

/** `"preferences"` reads every bullet as a `user_preference` with no commit, and knows only a `# ` title and `## ` headings. */
type Mode = "cerebrum" | "preferences";

export type ImportResult =
  | { status: "moved"; moved: number; leftOut: number; copy: string | null }
  | { status: "none" }
  | { status: "failed"; error: string };

export const IMPORTED_DIR = "imported";

const SECTION_KINDS = new Map<string, BulletKind>([
  ["project conventions", "project_convention"],
  ["user preferences", "project_convention"],
  ["memory", "memory"],
  ["key learnings", "memory"],
  ["do-not-repeat", "memory"],
]);
const SECTION_HEADING = /^##[ \t]+(.*?)[ \t\r]*$/;
const LINKS_LINE = /^<!--\s*links:.*-->\s*$/;

/** A `#` line's section: its kind (null for any heading but the five) and whether the import reads it; null for other lines. */
function headingOf(line: string, mode: Mode): { kind: BulletKind | null; known: boolean } | null {
  if (!line.startsWith("#")) return null;
  if (mode === "preferences")
    return {
      kind: "user_preference",
      known: line.startsWith("# ") || SECTION_HEADING.test(line),
    };
  const name = SECTION_HEADING.exec(line)?.[1];
  const kind = name === undefined ? null : (SECTION_KINDS.get(name.toLowerCase()) ?? null);
  return { kind, known: kind !== null || line.startsWith("# ") };
}

/** The section a run of non-bullet lines leaves open, and how many of them the import does not read. */
function readOther(
  lines: string[],
  open: BulletKind | null,
  mode: Mode,
): { kind: BulletKind | null; leftOut: number } {
  let kind = open;
  let leftOut = 0;
  for (const line of lines) {
    const heading = headingOf(line, mode);
    if (heading === null) leftOut += mode === "cerebrum" && LINKS_LINE.test(line.trim()) ? 0 : 1;
    else {
      kind = heading.kind;
      leftOut += heading.known ? 0 : 1;
    }
  }
  return { kind, leftOut };
}

/**
 * The bullets under the five headings (every bullet in `"preferences"` mode), in file order, with each
 * text redacted, and the count of non-blank lines that are neither a bullet's nor a title, section
 * heading or links line.
 */
function parseCerebrum(
  text: string,
  today: string,
  mode: Mode,
): { bullets: NewBullet[]; leftOut: number } {
  const bullets: NewBullet[] = [];
  let leftOut = 0;
  let kind: BulletKind | null = mode === "preferences" ? "user_preference" : null;
  for (const block of parseBlocks(text.split("\n"))) {
    const lines = block.lines.filter((line) => line.trim() !== "");
    if (block.kind === "other") {
      const read = readOther(lines, kind, mode);
      kind = read.kind;
      leftOut += read.leftOut;
      continue;
    }
    const bullet = kind === null ? null : bulletOf(kind, block.lines, today, mode);
    if (bullet === null) leftOut += lines.length;
    else bullets.push(bullet);
  }
  return { bullets, leftOut };
}

/** A bullet block as a row, or null when it holds no text. */
function bulletOf(kind: BulletKind, lines: string[], today: string, mode: Mode): NewBullet | null {
  const stamp = splitStamp(joinLines(lines.join("\n").replace(/^- /, "")));
  if (stamp.text === "") return null;
  const dates = [...stamp.text.matchAll(ISO_DATE)].map((m) => m[0]).sort();
  return {
    kind,
    text: redact(stamp.text),
    checkedDate: stamp.date ?? dates[dates.length - 1] ?? today,
    checkedSha: mode === "preferences" ? null : stamp.sha,
  };
}

/** Copies or renames `file` into `copyDir` as `<prefix>-<stamp>.md`; returns the copy's path. */
function setAside(
  file: string,
  copyDir: string,
  prefix: string,
  stamp: string,
  how: "copy" | "rename",
): string {
  fs.mkdirSync(copyDir, { recursive: true });
  const copy = path.join(copyDir, `${prefix}-${stamp}.md`);
  if (how === "copy") fs.copyFileSync(file, copy);
  else fs.renameSync(file, copy);
  return copy;
}

/** The links line's entries whose id survives a round trip through the line. */
function linksOf(text: string): { name: string; id: string }[] {
  const links: { name: string; id: string }[] = [];
  for (const { name, id } of cerebrumLinks(text))
    if (id !== null && linkable(id)) links.push({ name, id });
  return links;
}

type Insert = (bullets: NewBullet[], links: { name: string; id: string }[]) => number;

/** Reads `file` and hands its bullets and links to `insert` (not called with neither). */
function insertFrom(
  file: string,
  mode: Mode,
  insert: Insert,
  today: string,
): { moved: number; leftOut: number } {
  const text = fs.readFileSync(file, "utf-8");
  const { bullets, leftOut } = parseCerebrum(text, today, mode);
  const links = mode === "cerebrum" ? linksOf(text) : [];
  return {
    moved: bullets.length === 0 && links.length === 0 ? 0 : insert(bullets, links),
    leftOut,
  };
}

/** Inserts into the project's `memory.db`: its links, then its bullets. */
function insertIntoStore(root: string): Insert {
  return (bullets, links) => {
    const opened = openStoreForWrite(root);
    if (opened.status !== "open") throw new Error(`store is ${opened.status}`);
    try {
      opened.memory.addLinks(links);
      return opened.memory.importBullets(bullets);
    } finally {
      opened.memory.close();
    }
  };
}

/**
 * The one move: `archive`, when present, is copied aside and deleted first and its contents stay
 * out; then `file` is renamed aside and its bullets and links inserted from the copy through
 * `insert` (not called with neither), the copy renamed back when the insert throws. A throw
 * returns `failed` with `file` in place and nothing imported.
 */
function moveBullets(
  m: {
    file: string;
    archive: string;
    copyDir: string;
    prefix: string;
    mode: Mode;
    insert: Insert;
  },
  today: string,
): ImportResult {
  try {
    const stamp = fileStamp();
    if (fs.existsSync(m.archive)) {
      setAside(m.archive, m.copyDir, `${m.prefix}-archive`, stamp, "copy");
      fs.rmSync(m.archive);
    }
    if (!fs.existsSync(m.file)) return { status: "none" };
    const copy = setAside(m.file, m.copyDir, m.prefix, stamp, "rename");
    try {
      const { moved, leftOut } = insertFrom(copy, m.mode, m.insert, today);
      return { status: "moved", moved, leftOut, copy };
    } catch (err) {
      fs.renameSync(copy, m.file);
      throw err;
    }
  } catch (err) {
    return { status: "failed", error: errorMessage(err) };
  }
}

/**
 * Moves `.crank/cerebrum.md` into the project's `memory.db` and `.crank/cerebrum-archive.md` into
 * `.crank/backups/imported/`; prints nothing.
 */
export function importCerebrum(root: string, crankDir: string): ImportResult {
  return moveBullets(
    {
      file: path.join(crankDir, CEREBRUM_FILE),
      archive: path.join(crankDir, ARCHIVE_FILE),
      copyDir: path.join(crankDir, BACKUPS_DIR, IMPORTED_DIR),
      prefix: "cerebrum",
      mode: "cerebrum",
      insert: insertIntoStore(root),
    },
    localDate(Date.now()),
  );
}

export type RecoverResult =
  | Exclude<ImportResult, { status: "moved" }>
  | (Extract<ImportResult, { status: "moved" }> & { sha: string });

const GIT_RECOVER_TIMEOUT_MS = 10_000;

/**
 * For a project whose `.crank/cerebrum.md` is missing, which the caller checks, and whose store
 * holds no bullet row: imports the file as it stood before the most recent commit that deleted it,
 * saving that text as a copy under `.crank/backups/imported/` first. Any git miss, and a file with
 * no bullet, return `none`, with no copy left.
 */
export function recoverCerebrum(root: string, crankDir: string): RecoverResult {
  const store = readStoreSync(root, (m) => m.hasBullets());
  const empty = store.status === "missing" || (store.status === "open" && !store.value);
  if (!empty) return { status: "none" };

  const rel = `.crank/${CEREBRUM_FILE}`;
  const deleted = runGit(
    root,
    ["log", "-1", "--diff-filter=D", "--format=%H", "--", rel],
    GIT_RECOVER_TIMEOUT_MS,
  );
  if ("error" in deleted) return { status: "none" };
  const sha = deleted.stdout.trim();
  if (!isCommit(sha)) return { status: "none" };
  const text = runGit(root, ["show", `${sha}^:./${rel}`], GIT_RECOVER_TIMEOUT_MS);
  if ("error" in text) return { status: "none" };

  const copy = path.join(crankDir, BACKUPS_DIR, IMPORTED_DIR, `cerebrum-${fileStamp()}.md`);
  try {
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.writeFileSync(copy, text.stdout);
  } catch (err) {
    return { status: "failed", error: errorMessage(err) };
  }
  const result = importCerebrumCopy(root, copy);
  if (result.status === "failed") return result;
  if (result.status === "moved" && result.moved > 0) return { ...result, sha };
  fs.rmSync(copy, { force: true });
  return { status: "none" };
}

/**
 * Inserts the bullets and links of `file`, a copy `importCerebrum` set aside or `recoverCerebrum`
 * wrote from git, into the project's `memory.db` by the same rules; copies and deletes nothing.
 */
export function importCerebrumCopy(root: string, file: string): ImportResult {
  try {
    const { moved, leftOut } = insertFrom(
      file,
      "cerebrum",
      insertIntoStore(root),
      localDate(Date.now()),
    );
    return { status: "moved", moved, leftOut, copy: file };
  } catch (err) {
    return { status: "failed", error: errorMessage(err) };
  }
}

/**
 * Moves `<crank home>/preferences.md` into `preferences.db` and `preferences-archive.md` into
 * `<crank home>/backups/preferences/imported/`; prints nothing.
 */
export function importPreferences(): ImportResult {
  const home = crankHome();
  return moveBullets(
    {
      file: preferencesFile(),
      archive: path.join(home, PREFERENCES_ARCHIVE_FILE),
      copyDir: path.join(home, PREFERENCES_BACKUP_DIR, IMPORTED_DIR),
      prefix: "preferences",
      mode: "preferences",
      insert(bullets) {
        const opened = openPreferencesForWrite(home);
        if (opened.status !== "open") throw new Error(`store is ${opened.status}`);
        try {
          return opened.store.importBullets(bullets);
        } finally {
          opened.store.close();
        }
      },
    },
    localDate(Date.now()),
  );
}

export function movedLine(
  from: string,
  into: string,
  r: Extract<ImportResult, { status: "moved" }>,
): string {
  return `crank-mem: moved ${r.moved} bullets from ${from} into ${into} (${r.leftOut} lines left out; copy at ${r.copy}).`;
}

export function failedLine(from: string, into: string, error: string): string {
  return `crank-mem: could not move ${from} into ${into} (${error})`;
}
