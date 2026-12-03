// Markdown bullet grouping that keeps wrapped lines and sub-bullets with their bullet, with lines carried verbatim.

import type { Bullet, BulletKind } from "./bullet-store.ts";

/** A `YYYY-MM-DD` date. Global: use matchAll, match or replace, never test or exec. */
export const ISO_DATE = /\b(\d{4})-(\d{2})-(\d{2})\b/g;

/**
 * A date with the `@<hex>` commit stamp written right after it, if any, as in
 * `(2026-11-24 @a1b2c3d4e5f6)`: group 1 the date, group 2 the stamp's hex. Global: use matchAll or
 * replace, never test or exec. Any other `@` text is no stamp.
 */
export const STAMPED_DATE = /\b(\d{4}-\d{2}-\d{2})(?:\s+@([0-9a-f]{7,40}))?\b/g;

/** The commit a bullet was last confirmed at: its last date's stamp; null when the text carries none. */
export function bulletSha(text: string): string | null {
  let sha: string | null = null;
  for (const m of text.matchAll(STAMPED_DATE)) sha = m[2] ?? sha;
  return sha;
}

export interface Block {
  kind: "bullet" | "other";
  /** Raw lines, verbatim and in order. */
  lines: string[];
}

function appendOther(blocks: Block[], line: string): void {
  const last = blocks[blocks.length - 1];
  if (last && last.kind === "other") last.lines.push(line);
  else blocks.push({ kind: "other", lines: [line] });
}

/**
 * Group lines into bullet blocks and everything else.
 *
 * A bullet opens at a top-level `- ` line and absorbs every following line
 * until the next top-level bullet or a heading. A `#`-prefixed line is a hard
 * boundary, so a nested `### Heading` is never swallowed by the bullet above it.
 *
 * Every input line lands in exactly one block, in order, so
 * `blocks.flatMap((b) => b.lines)` reproduces the input.
 */
export function parseBlocks(lines: string[]): Block[] {
  const blocks: Block[] = [];
  let open: Block | null = null;
  for (const line of lines) {
    if (line.startsWith("#")) {
      open = null;
      appendOther(blocks, line);
    } else if (line.startsWith("- ")) {
      open = { kind: "bullet", lines: [line] };
      blocks.push(open);
    } else if (open) {
      open.lines.push(line);
    } else {
      appendOther(blocks, line);
    }
  }
  return blocks;
}

/** Whole bullets, oldest first: block lines joined, trailing blanks dropped. */
export function parseBullets(lines: string[]): string[] {
  return parseBlocks(lines)
    .filter((b) => b.kind === "bullet")
    .map((b) => b.lines.join("\n").trimEnd());
}

const KIND_HEADINGS: Record<BulletKind, string> = {
  user_preference: "User Preferences",
  project_convention: "Project Conventions",
  memory: "Memory",
};

/** A bullet as a markdown line: `- <text> (<checked date> @<sha>)`, without the `@<sha>` when it has none. */
export function renderBullet(b: {
  text: string;
  checkedDate: string;
  checkedSha: string | null;
}): string {
  return `- ${b.text} (${b.checkedDate}${b.checkedSha === null ? "" : ` @${b.checkedSha}`})`;
}

/** Each kind's heading, then its bullets one per line, as the cerebrum reads; a kind with no bullet keeps its heading. */
export function renderCerebrum(
  bullets: Bullet[],
  kinds: readonly BulletKind[] = ["project_convention", "memory"],
): string {
  return kinds
    .flatMap((kind) => [
      `## ${KIND_HEADINGS[kind]}`,
      ...bullets.filter((b) => b.kind === kind).map(renderBullet),
    ])
    .join("\n");
}
