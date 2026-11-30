// Codex apply_patch text parser. Writes arrive as tool_name "apply_patch"
// with tool_input.command = raw patch text (ADR 0003):
//   *** Begin Patch
//   *** Add File: <path> | *** Update File: <path> | *** Delete File: <path>

export interface PatchOp {
  path: string;
  deleted: boolean;
  kind: "add" | "update" | "delete";
  /** An update's old-text blocks: each `@@` hunk's context and `-` lines, prefix removed. */
  hunks: string[][];
}

const HEADER = /^\*\*\* (Add|Update|Delete) File: (.+)$/;
const MOVE = /^\*\*\* Move to: (.+)$/;
const END_OF_FILE = "*** End of File";
const END_PATCH = "*** End Patch";

/** Adds a patch body line to `update`'s hunks and returns the hunk left open. */
function addBodyLine(update: PatchOp, open: string[] | null, line: string): string[] | null {
  if (line === END_OF_FILE) return null;
  if (line === "") {
    open?.push("");
    return open;
  }
  const opens = line.startsWith("@@");
  const text = line.startsWith(" ") || line.startsWith("-");
  if (!opens && !text) return open;
  let hunk = opens ? null : open;
  if (!hunk) {
    hunk = [];
    update.hunks.push(hunk);
  }
  if (text) hunk.push(line.slice(1));
  return hunk;
}

/** Parse apply_patch text: Add/Update ⇒ reindex, Delete ⇒ drop, Move to ⇒ both. */
export function parseApplyPatch(patchText: string): PatchOp[] {
  const ops: PatchOp[] = [];
  let update: PatchOp | null = null;
  let hunk: string[] | null = null;
  const lines = patchText.split("\n");
  if (lines.at(-1) === "") lines.pop();
  for (const line of lines) {
    if (line === END_PATCH) break;
    const header = HEADER.exec(line);
    if (header) {
      const kind = header[1]!.toLowerCase() as PatchOp["kind"];
      const op = { path: header[2]!.trim(), deleted: kind === "delete", kind, hunks: [] };
      ops.push(op);
      update = kind === "update" ? op : null;
      hunk = null;
      continue;
    }
    // Rename: "*** Update File: old" followed by "*** Move to: new" — the old
    // path is gone, the content now lives at the new path.
    const move = MOVE.exec(line);
    if (move && ops.length > 0) {
      ops[ops.length - 1]!.deleted = true;
      ops.push({ path: move[1]!.trim(), deleted: false, kind: "add", hunks: [] });
      continue;
    }
    if (update) hunk = addBodyLine(update, hunk, line);
  }
  return ops;
}
