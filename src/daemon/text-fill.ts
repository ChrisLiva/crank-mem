import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs, positive } from "../cli/args.ts";
import { COMMANDS } from "../cli/commands.ts";
import { CRANK_DIR, errorMessage, loadConfig } from "../hooks/lib/config.ts";
import { readStoreSync } from "../hooks/lib/memory.ts";
import {
  openTextForWrite,
  sessionTextOn,
  readCoverage,
  stretchToFill,
  type Stretch,
  type TextWriter,
  type Written,
} from "./text-store.ts";
import { distill, placeOf } from "./transcript.ts";

// `crank-mem text-job <root>` fills each digested session's missing session text from its transcript.
// It makes no model call: the text of a stretch is the prose `distill` reads from the transcript.

const TEXT_FILL_BUDGET_MS = 30_000;

function switchesOn(root: string): boolean {
  const config = loadConfig(path.join(root, CRANK_DIR));
  return config.digest && sessionTextOn(root);
}

type Item = { transcriptPath: string; stretch: Stretch };

/** The digested sessions whose transcript remains and whose text may lag their digested position, oldest first; null when a store will not read. */
function work(root: string): Item[] | null {
  const owned = readStoreSync(root, (m) => m.ownSessions());
  if (owned.status === "missing") return [];
  if (owned.status !== "open") return null;
  const coverage = readCoverage(root);
  if (coverage.status === "newer") return [];
  if (coverage.status !== "open" && coverage.status !== "missing") return null;
  const covered = coverage.status === "open" ? coverage.value : new Map();
  const items: Item[] = [];
  for (const session of owned.value) {
    const stretch = stretchToFill(session, covered.get(session.id));
    if (stretch !== null && !laterByTime(stretch) && readable(session.transcriptPath))
      items.push({ transcriptPath: session.transcriptPath, stretch });
  }
  return items;
}

/**
 * True when coverage is later than the position by timestamp. The back-fill leaves such a session for a
 * later sweep rather than read its transcript on every one; a later position past both fills the stretch.
 */
function laterByTime({ from, to }: Stretch): boolean {
  return from !== null && Date.parse(from.timestamp) > Date.parse(to.timestamp);
}

function readable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Stores the stretch's prose when the transcript puts its end after the coverage position. `ahead` stores no
 * text: the transcript holds the end at or before the coverage position, and the coverage row records it. A
 * transcript without the end marks the stretch unreachable.
 */
function fill(
  store: Pick<TextWriter, "keep" | "mark" | "markAhead">,
  { transcriptPath, stretch }: Item,
): Written | "ahead" {
  const place = placeOf(transcriptPath, stretch.from, stretch.to);
  if (place === "before") {
    const w = store.markAhead(stretch);
    return w === "written" ? "ahead" : w;
  }
  if (place === "absent") return store.mark(stretch, "unreachable");
  const d = distill(transcriptPath, stretch.from, Number.MAX_SAFE_INTEGER, stretch.to);
  return store.keep(stretch, d.prose, null);
}

/** True when a digested session of the project lacks text its transcript can supply; false when either switch is off or a store will not read. */
export function textDue(root: string): boolean {
  return switchesOn(root) && (work(root)?.length ?? 0) > 0;
}

/** Exit 1 (a store that will not read or open, a missed write or a throw) asks the daemon to hold the project. */
export async function run(args: string[]): Promise<number> {
  const root = args[0];
  if (root === undefined) {
    console.error(COMMANDS["text-job"].usage);
    return 1;
  }
  if (!switchesOn(root)) return 0;
  const { flags } = parseArgs(args.slice(1), COMMANDS["text-job"].value);
  const budgetMs = positive(flags["budget-ms"], TEXT_FILL_BUDGET_MS);
  const items = work(root);
  if (items === null) return 1;
  if (items.length === 0) return 0;
  const opened = openTextForWrite(root);
  if (opened.status !== "open") return opened.status === "newer" ? 0 : 1;
  try {
    return fillWithin(opened.store, items, budgetMs) ? 0 : 1;
  } finally {
    opened.store.close();
  }
}

/** Fills at least one item, then none that would start after `budgetMs`; stops when the switch reads off; false when any item threw or missed. A session found past its digested position is recorded and does not fail the run. */
export function fillWithin(
  store: Pick<TextWriter, "keep" | "mark" | "markAhead">,
  items: Item[],
  budgetMs: number,
): boolean {
  const start = Date.now();
  let ok = true;
  for (const [done, item] of items.entries()) {
    if (done > 0 && Date.now() - start >= budgetMs) break;
    try {
      switch (fill(store, item)) {
        case "written":
          break;
        case "off":
          return ok;
        case "missed":
          console.error(
            `crank-mem: session text skipped (${item.stretch.sessionId}: coverage moved)`,
          );
          ok = false;
          break;
        case "ahead":
          console.error(
            `crank-mem: session text skipped (${item.stretch.sessionId}: coverage is past the digested position)`,
          );
      }
    } catch (err) {
      console.error(`crank-mem: session text skipped (${errorMessage(err)})`);
      ok = false;
    }
  }
  return ok;
}
