// Codex apply_patch text parser. Writes arrive as tool_name "apply_patch"
// with tool_input.command = raw patch text (ADR 0003):
//   *** Begin Patch
//   *** Add File: <path> | *** Update File: <path> | *** Delete File: <path>

export interface PatchOp {
  path: string;
  kind: "add" | "update" | "delete" | "move";
  /** An update's old-text blocks: each `@@` hunk's context and `-` lines, prefix removed. */
  hunks: Hunk[];
}

/**
 * `lines` is the hunk's old text; `changed` indexes the lines it changes: each `-` line, and for
 * a `+` run with no `-` line, the old line it follows (or, at the hunk's start, precedes).
 */
interface Hunk {
  lines: string[];
  changed: number[];
}

const HEADER = /^\*\*\* (Add|Update|Delete) File: (.+)$/;
const MOVE = /^\*\*\* Move to: (.+)$/;
const END_OF_FILE = "*** End of File";
const END_PATCH = "*** End Patch";

/** An open hunk and whether the next old line takes a `+` run's mark. */
type Open = { hunk: Hunk; markNext: boolean } | null;

/** Adds a patch body line to `update`'s hunks and returns the hunk left open. */
function addBodyLine(update: PatchOp, open: Open, line: string): Open {
  if (line === END_OF_FILE) return null;
  const opens = line.startsWith("@@");
  const kind = line === "" ? " " : line[0];
  if (!opens && kind !== " " && kind !== "-" && kind !== "+") return open;
  if (line === "" && open === null) return open;
  let at = opens ? null : open;
  if (!at) {
    at = { hunk: { lines: [], changed: [] }, markNext: false };
    update.hunks.push(at.hunk);
  }
  if (opens) return at;
  const { hunk } = at;
  if (kind === "+") {
    const last = hunk.lines.length - 1;
    if (last < 0) at.markNext = true;
    else if (!hunk.changed.includes(last)) hunk.changed.push(last);
    return at;
  }
  if (kind === "-" || at.markNext) hunk.changed.push(hunk.lines.length);
  at.markNext = false;
  hunk.lines.push(line.slice(1));
  return at;
}

/** Parse apply_patch text: Add/Update ⇒ reindex, Delete ⇒ drop, Move to ⇒ both. */
export function parseApplyPatch(patchText: string): PatchOp[] {
  const ops: PatchOp[] = [];
  let update: PatchOp | null = null;
  let hunk: Open = null;
  const lines = patchText.split("\n");
  if (lines.at(-1) === "") lines.pop();
  for (const line of lines) {
    if (line === END_PATCH) break;
    const header = HEADER.exec(line);
    if (header) {
      const kind = header[1]!.toLowerCase() as PatchOp["kind"];
      const op = { path: header[2]!.trim(), kind, hunks: [] };
      ops.push(op);
      update = kind === "update" ? op : null;
      hunk = null;
      continue;
    }
    // Rename: "*** Update File: old" followed by "*** Move to: new" — the old
    // path is gone, the content now lives at the new path.
    const move = MOVE.exec(line);
    if (move && ops.length > 0) {
      ops[ops.length - 1]!.kind = "move";
      ops.push({ path: move[1]!.trim(), kind: "add", hunks: [] });
      continue;
    }
    if (update) hunk = addBodyLine(update, hunk, line);
  }
  return ops;
}
