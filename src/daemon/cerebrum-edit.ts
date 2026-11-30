import { ISO_DATE, parseBlocks } from "../hooks/lib/bullets.ts";
import { PRUNE_LINE_LIMIT, PRUNE_TOKEN_LIMIT } from "../hooks/lib/cerebrum-files.ts";
import { estimateProseTokens } from "../hooks/lib/tokens.ts";
import { redact } from "./redact.ts";

// Pure cerebrum editing for consolidation: number the bullets so the model can
// name them, then apply its edits. No I/O; the caller reads and writes files.

export type CerebrumEdit =
  | { op: "add"; heading: string; bullet: string; proposal: number | null }
  | { op: "replace"; bulletId: number; bullet: string; reason: string; proposal: number | null }
  | { op: "remove"; bulletId: number; reason: string };

export type NumberedCerebrum = {
  headings: string[];
  bullets: { id: number; heading: string; text: string }[];
};

type NumberedBlock = { lines: string[]; id: number | null; heading: string | null };

const SECTION = "## ";

/** Index just past a bullet block's last non-blank line: its changed lines end here. */
function changedEnd(lines: string[]): number {
  let end = lines.length;
  while (end > 0 && lines[end - 1]!.trim() === "") end--;
  return end;
}

const joinTrimmed = (lines: string[]): string =>
  lines
    .map((l) => l.trim())
    .filter((l) => l !== "")
    .join(" ");

/** Every block of `md`, with each bullet under a `## ` section numbered from 1. */
function walk(md: string): NumberedBlock[] {
  const out: NumberedBlock[] = [];
  let heading: string | null = null;
  let next = 1;
  for (const block of parseBlocks(md.split("\n"))) {
    if (block.kind === "other") {
      out.push({ lines: block.lines, id: null, heading });
      for (const line of block.lines)
        if (line.startsWith(SECTION)) heading = line.slice(SECTION.length).trim();
    } else {
      out.push({ lines: block.lines, id: heading === null ? null : next++, heading });
    }
  }
  return out;
}

export function numberBullets(md: string): NumberedCerebrum {
  const headings = md
    .split("\n")
    .filter((l) => l.startsWith(SECTION))
    .map((l) => l.slice(SECTION.length).trim());
  const bullets = walk(md).flatMap((b) => {
    if (b.id === null || b.heading === null) return [];
    const lines = b.lines.slice(0, changedEnd(b.lines));
    return [
      { id: b.id, heading: b.heading, text: joinTrimmed([lines[0]!.slice(2), ...lines.slice(1)]) },
    ];
  });
  return { headings, bullets };
}

/** A date with the `@sha` stamp after it, if any. */
const STAMPED_DATE = /\b(\d{4}-\d{2}-\d{2})(?:\s+@[0-9a-f]{7,40})?\b/g;
const STAMP_LENGTH = 12;

/**
 * `line` with its last date followed by `@<head>` (the date alone when `head` is null), that date
 * moved to today when `renew` is set, or, without a date, ` (<today> @<head>)`.
 */
function stamp(line: string, today: string, head: string | null, renew = false): string {
  const mark = head === null ? "" : ` @${head.slice(0, STAMP_LENGTH)}`;
  const dates = [...line.matchAll(STAMPED_DATE)];
  const last = dates.at(-1);
  if (!last) return `${line} (${today}${mark})`;
  const at = last.index!;
  return line.slice(0, at) + (renew ? today : last[1]) + mark + line.slice(at + last[0].length);
}

/**
 * The bullet line as written to cerebrum: redacted, one line, a leading `- `, and a date that
 * carries the commit the run checked it at (`(2026-11-04 @0123456789ab)`); "" when empty.
 */
function writeBullet(bullet: string, today: string, head: string | null): string {
  let line = joinTrimmed(redact(bullet).split("\n"));
  if (line === "") return "";
  if (!line.startsWith("- ")) line = `- ${line}`;
  return stamp(line, today, head);
}

/** Pass 0: move each due bullet no edit names to today and `head`, on the line that holds its date. */
function restampBullets(
  blocks: NumberedBlock[],
  edits: CerebrumEdit[],
  due: ReadonlySet<number>,
  today: string,
  head: string | null,
): void {
  if (head === null) return;
  const named = new Set(edits.flatMap((e) => (e.op === "add" ? [] : [e.bulletId])));
  for (const block of blocks) {
    if (block.id === null || !due.has(block.id) || named.has(block.id)) continue;
    const end = changedEnd(block.lines);
    let at = block.lines.slice(0, end).findLastIndex((l) => l.match(ISO_DATE) !== null);
    if (at < 0) at = end - 1;
    block.lines = block.lines.map((l, i) => (i === at ? stamp(l, today, head, true) : l));
  }
}

/** Where an add under `heading` goes in `lines`, or -1 when no `## ` line matches. */
function insertionPoint(lines: string[], heading: string): number {
  const want = heading.trim().toLowerCase();
  const start = lines.findIndex(
    (l) => l.startsWith(SECTION) && l.slice(SECTION.length).trim().toLowerCase() === want,
  );
  if (start < 0) return -1;
  let end = lines.findIndex((l, i) => i > start && l.startsWith(SECTION));
  if (end < 0) end = lines.length;
  let at = start + 1;
  let offset = start + 1;
  for (const block of parseBlocks(lines.slice(start + 1, end))) {
    if (block.kind === "bullet") at = offset + changedEnd(block.lines);
    offset += block.lines.length;
  }
  return at;
}

/** Pass 1: apply the replace and remove edits to `blocks` in place, archiving each bullet they change. */
function changeBullets(
  blocks: NumberedBlock[],
  edits: CerebrumEdit[],
  today: string,
  head: string | null,
  skipped: Set<number>,
): string[] {
  const archived: string[] = [];
  const changed = new Set<number>();
  for (const [i, edit] of edits.entries()) {
    if (edit.op === "add") continue;
    const block = blocks.find((b) => b.id === edit.bulletId);
    const written = edit.op === "replace" ? writeBullet(edit.bullet, today, head) : null;
    if (!block || changed.has(edit.bulletId) || written === "") {
      skipped.add(i);
      continue;
    }
    changed.add(edit.bulletId);
    const end = changedEnd(block.lines);
    archived.push(
      `${block.lines.slice(0, end).join("\n")}\n  - archived ${today}: ${redact(edit.reason)}`,
    );
    block.lines = [...(written === null ? [] : [written]), ...block.lines.slice(end)];
  }
  return archived;
}

/** Pass 2: insert the add edits into `lines`, each measured against the limits after the adds before it. */
function addBullets(
  lines: string[],
  edits: CerebrumEdit[],
  today: string,
  head: string | null,
  skipped: Set<number>,
): string[] {
  for (const [i, edit] of edits.entries()) {
    if (edit.op !== "add") continue;
    const written = writeBullet(edit.bullet, today, head);
    const at = written === "" ? -1 : insertionPoint(lines, edit.heading);
    const next = at < 0 ? [] : [...lines.slice(0, at), written, ...lines.slice(at)];
    if (
      at < 0 ||
      next.length > PRUNE_LINE_LIMIT ||
      estimateProseTokens(next.join("\n")) > PRUNE_TOKEN_LIMIT
    ) {
      skipped.add(i);
      continue;
    }
    lines = next;
  }
  return lines;
}

/**
 * Apply `edits` to `md`. Each written bullet carries `head`, the commit the run checked it at;
 * `due` names the bullets of `md` the run rechecked, and those no edit names are restamped with
 * today and `head`. With no `head`, nothing writes an `@`.
 */
export function applyEdits(
  md: string,
  edits: CerebrumEdit[],
  today: string,
  head: string | null = null,
  due: ReadonlySet<number> = new Set(),
): { md: string; archived: string[]; skipped: CerebrumEdit[] } {
  const blocks = walk(md);
  const skipped = new Set<number>();
  restampBullets(blocks, edits, due, today, head);
  const archived = changeBullets(blocks, edits, today, head, skipped);
  const lines = addBullets(
    blocks.flatMap((b) => b.lines),
    edits,
    today,
    head,
    skipped,
  );
  return { md: lines.join("\n"), archived, skipped: edits.filter((_, i) => skipped.has(i)) };
}
