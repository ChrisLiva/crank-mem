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
} from "../hooks/lib/cerebrum-files.ts";
import { errorMessage } from "../hooks/lib/config.ts";
import { localDate, openStoreForWrite } from "../hooks/lib/memory.ts";

// `upgrade` moves .crank/cerebrum.md into memory.db: a copy under backups/imported/, one row per
// bullet and one project link per linkable entry of its links line, then the file's deletion.

export type ImportResult =
  | { status: "moved"; moved: number; leftOut: number; copy: string | null }
  | { status: "none" }
  | { status: "failed"; error: string };

const IMPORTED_DIR = "imported";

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
function headingOf(line: string): { kind: BulletKind | null; known: boolean } | null {
  if (!line.startsWith("#")) return null;
  const name = SECTION_HEADING.exec(line)?.[1];
  const kind = name === undefined ? null : (SECTION_KINDS.get(name.toLowerCase()) ?? null);
  return { kind, known: kind !== null || line.startsWith("# ") };
}

/** The section a run of non-bullet lines leaves open, and how many of them the import does not read. */
function readOther(
  lines: string[],
  open: BulletKind | null,
): { kind: BulletKind | null; leftOut: number } {
  let kind = open;
  let leftOut = 0;
  for (const line of lines) {
    const heading = headingOf(line);
    if (heading === null) leftOut += LINKS_LINE.test(line.trim()) ? 0 : 1;
    else {
      kind = heading.kind;
      leftOut += heading.known ? 0 : 1;
    }
  }
  return { kind, leftOut };
}

/**
 * The bullets under the five headings, in file order, with each text redacted, and the count of
 * non-blank lines that are neither a bullet's nor a title, section heading or links line.
 */
function parseCerebrum(text: string, today: string): { bullets: NewBullet[]; leftOut: number } {
  const bullets: NewBullet[] = [];
  let leftOut = 0;
  let kind: BulletKind | null = null;
  for (const block of parseBlocks(text.split("\n"))) {
    const lines = block.lines.filter((line) => line.trim() !== "");
    if (block.kind === "other") {
      const read = readOther(lines, kind);
      kind = read.kind;
      leftOut += read.leftOut;
      continue;
    }
    const bullet = kind === null ? null : bulletOf(kind, block.lines, today);
    if (bullet === null) leftOut += lines.length;
    else bullets.push(bullet);
  }
  return { bullets, leftOut };
}

/** A bullet block as a row, or null when it holds no text. */
function bulletOf(kind: BulletKind, lines: string[], today: string): NewBullet | null {
  const stamp = splitStamp(joinLines(lines.join("\n").replace(/^- /, "")));
  if (stamp.text === "") return null;
  const dates = [...stamp.text.matchAll(ISO_DATE)].map((m) => m[0]).sort();
  return {
    kind,
    text: redact(stamp.text),
    checkedDate: stamp.date ?? dates[dates.length - 1] ?? today,
    checkedSha: stamp.sha,
  };
}

/** Copies `file` into `copyDir` as `<prefix>-<stamp>.md`, then removes it; returns the copy's path. */
function setAside(file: string, copyDir: string, prefix: string, stamp: string): string {
  fs.mkdirSync(copyDir, { recursive: true });
  const copy = path.join(copyDir, `${prefix}-${stamp}.md`);
  fs.copyFileSync(file, copy);
  return copy;
}

/** The links line's entries whose id survives a round trip through the line. */
function linksOf(text: string): { name: string; id: string }[] {
  const links: { name: string; id: string }[] = [];
  for (const { name, id } of cerebrumLinks(text))
    if (id !== null && linkable(id)) links.push({ name, id });
  return links;
}

/**
 * The one move: copy `file`, insert its bullets and links through `insert` (not called with
 * neither), then delete it; `archive`, when present, is copied and deleted and its contents stay out. A throw leaves
 * `file` in place.
 */
function moveBullets(
  m: {
    file: string;
    archive: string;
    copyDir: string;
    prefix: string;
    insert: (bullets: NewBullet[], links: { name: string; id: string }[]) => number;
  },
  today: string,
): ImportResult {
  try {
    const stamp = fileStamp();
    let result: ImportResult = { status: "none" };
    if (fs.existsSync(m.file)) {
      const copy = setAside(m.file, m.copyDir, m.prefix, stamp);
      const text = fs.readFileSync(m.file, "utf-8");
      const { bullets, leftOut } = parseCerebrum(text, today);
      const links = linksOf(text);
      const moved = bullets.length === 0 && links.length === 0 ? 0 : m.insert(bullets, links);
      fs.rmSync(m.file);
      result = { status: "moved", moved, leftOut, copy };
    }
    if (fs.existsSync(m.archive)) {
      setAside(m.archive, m.copyDir, `${m.prefix}-archive`, stamp);
      fs.rmSync(m.archive);
    }
    return result;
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
      insert(bullets, links) {
        const opened = openStoreForWrite(root);
        if (opened.status !== "open") throw new Error(`store is ${opened.status}`);
        try {
          opened.memory.addLinks(links);
          return opened.memory.importBullets(bullets);
        } finally {
          opened.memory.close();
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
