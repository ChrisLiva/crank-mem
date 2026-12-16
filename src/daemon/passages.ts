/** The most characters one passage holds; the embedding model reads 512 tokens. */
export const PASSAGE_CHARS = 1500;

/** What `src/daemon/transcript.ts` writes at the start of each block after its `\n\n` separator. */
const BLOCK_START = /\[USER\]\n|\[ASSISTANT\]\n|\[TOOL_(?:USE|RESULT) [^\]\n]*\] /y;

function startsBlock(text: string, index: number): boolean {
  BLOCK_START.lastIndex = index;
  return BLOCK_START.test(text);
}

/** The block start in `(low, high]` nearest `high`, or -1. */
function lastBlockStart(text: string, low: number, high: number): number {
  for (let gap = text.lastIndexOf("\n\n", high - 2); gap >= 0 && gap + 2 > low;) {
    if (startsBlock(text, gap + 2)) return gap + 2;
    gap = gap === 0 ? -1 : text.lastIndexOf("\n\n", gap - 1);
  }
  return -1;
}

/** Where the passage starting at `from` ends; more than `max` characters remain. */
function endOf(text: string, from: number, max: number): number {
  const low = from + max / 2;
  const high = from + max;
  const block = lastBlockStart(text, low, high);
  if (block >= 0) return block;
  const blank = text.lastIndexOf("\n\n", high - 2) + 2;
  if (blank > low) return blank;
  const line = text.lastIndexOf("\n", high - 1) + 1;
  if (line > low) return line;
  const last = text.charCodeAt(high - 1);
  return last >= 0xd800 && last <= 0xdbff && high - 1 > from ? high - 1 : high;
}

/** `text` as consecutive passages of at most `max` characters whose concatenation is `text`. */
export function cutPassages(text: string, max = PASSAGE_CHARS): string[] {
  const passages: string[] = [];
  let from = 0;
  while (text.length - from > max) {
    const end = endOf(text, from, max);
    passages.push(text.slice(from, end));
    from = end;
  }
  if (from < text.length) passages.push(text.slice(from));
  return passages;
}
