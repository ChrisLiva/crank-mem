import * as fs from "node:fs";
import { unlandedProposals, type BulletEdit } from "../hooks/lib/bullet-store.ts";
import { joinLines, KIND_HEADINGS, splitStamp } from "../hooks/lib/bullets.ts";
import { errorMessage } from "../hooks/lib/config.ts";
import { debugEvent } from "../hooks/lib/debug.ts";
import type { Memory } from "../hooks/lib/memory.ts";
import { openPreferencesForWrite } from "../hooks/lib/preferences-store.ts";
import { preferencesFile } from "../hooks/lib/user-state.ts";
import { PROPOSAL_KINDS } from "../hooks/lib/wire.ts";
import { redact } from "./redact.ts";

// An ok consolidation run's edits: each model edit narrowed, routed to the project's store or the
// user's preferences, a preference write that names no proposal dropped, and both stores written.

export type OutputEdit = {
  op: BulletEdit["op"];
  heading?: string;
  bullet_id?: number;
  user_bullet_id?: number;
  bullet?: string;
  proposal?: number;
  reason?: string;
};

type OkRun = {
  edits: OutputEdit[];
  proposals: { id: number; verdict: "accepted" | "rejected"; reason: string }[];
  stale: { id: number; verdict: "confirmed" | "cleared" }[];
  sentProposals: Set<number>;
  sentStale: Set<number>;
  startedMs: number;
  head: string | null;
  model: string;
  costUsd: number;
  today: string;
  due: ReadonlySet<number>;
};

/** True when the edit lands in the user's preferences: an add under the user preferences heading, or a replace or remove naming a [U<id>] bullet; an add's heading alone fixes the kind it inserts. */
const isUserEdit = (e: OutputEdit): boolean =>
  e.op === "add"
    ? e.heading?.trim().toLowerCase() === KIND_HEADINGS.user_preference.toLowerCase()
    : e.user_bullet_id !== undefined;

/** True when the edit adds or replaces a preference with no proposal: model output alone does not write the user-global store, though a remove of its bullet may. */
const isBareUserWrite = (e: OutputEdit): boolean =>
  e.proposal === undefined && e.op !== "remove" && isUserEdit(e);

/** The output edit as the bullet store takes it, or null when it lacks a field its op needs, names an unsent proposal, both kinds of bullet or a heading no kind has, or leaves no text. */
function narrow(e: OutputEdit, sent: Set<number>): BulletEdit | null {
  if (e.proposal !== undefined && !sent.has(e.proposal)) return null;
  const proposal = e.proposal ?? null;
  const text = e.bullet === undefined ? "" : bulletText(e.bullet);
  if (e.op === "add") {
    const heading = e.heading?.trim().toLowerCase();
    const kind = PROPOSAL_KINDS.find((k) => KIND_HEADINGS[k].toLowerCase() === heading);
    return kind !== undefined && text !== "" ? { op: "add", kind, text, proposal } : null;
  }
  if (e.bullet_id !== undefined && e.user_bullet_id !== undefined) return null;
  const id = e.user_bullet_id ?? e.bullet_id;
  if (id === undefined || e.reason === undefined) return null;
  const reason = redact(e.reason);
  if (e.op === "remove") return { op: "remove", id, reason };
  return text === "" ? null : { op: "replace", id, text, reason, proposal };
}

/** The model's bullet as stored text: one line, without its leading `- `, its trailing stamp or any secret. */
function bulletText(bullet: string): string {
  const line = joinLines(bullet);
  return redact(splitStamp(line.startsWith("- ") ? line.slice(2) : line).text);
}

/** The edit for the user's preferences (`user`) or for the project's bullets, null when it does not narrow; a bare write to the preferences never does. */
function narrowEdit(e: OutputEdit, sent: Set<number>): { user: boolean; edit: BulletEdit } | null {
  const user = isUserEdit(e);
  const edit = user && isBareUserWrite(e) ? null : narrow(e, sent);
  return edit && { user, edit };
}

/** The proposals `edits` name: a remove names none. */
const proposalsOf = (edits: BulletEdit[]): number[] =>
  edits.flatMap((e) => (e.op !== "remove" && e.proposal !== null ? [e.proposal] : []));

/**
 * Narrow the output edits into those for the project's bullets and those for the user's
 * preferences. `failed` holds the proposals an edit named but could not land: it did not narrow.
 */
function splitEdits(
  output: OutputEdit[],
  sentProposals: Set<number>,
): { bulletEdits: BulletEdit[]; userEdits: BulletEdit[]; failed: Set<number> } {
  const bulletEdits: BulletEdit[] = [];
  const userEdits: BulletEdit[] = [];
  const failed = new Set<number>();
  for (const e of output) {
    const narrowed = narrowEdit(e, sentProposals);
    if (narrowed === null) {
      if (e.op !== "remove" && e.proposal !== undefined) failed.add(e.proposal);
    } else (narrowed.user ? userEdits : bulletEdits).push(narrowed.edit);
  }
  return { bulletEdits, userEdits, failed };
}

/**
 * Apply `edits` to the preferences store, which they create when it does not exist, and return the
 * proposals that did not land: those of an edit skipped as anything but a duplicate of a live
 * preference, or all of them when the store does not open or the write throws.
 */
function writeUserEdits(edits: BulletEdit[], today: string): number[] {
  const opened = openPreferencesForWrite();
  if (opened.status !== "open") return proposalsOf(edits);
  try {
    const skipped = opened.store.applyBulletEdits(edits, today);
    return unlandedProposals(skipped);
  } catch (err) {
    debugEvent("preferences-write-failed", { error: errorMessage(err) });
    return proposalsOf(edits);
  } finally {
    opened.store.close();
  }
}

/** Records an ok run: narrows and routes the model's edits, writes the preferences, then the project store's record with every sent verdict. */
export function recordOkRun(memory: Memory, run: OkRun): void {
  const { bulletEdits, userEdits, failed } = splitEdits(run.edits, run.sentProposals);
  // The preferences are written first: a write that fails leaves only its own proposals pending.
  // Preference edits wait for `upgrade` to import preferences.md; this check can go once no install can still hold one.
  if (userEdits.length > 0) {
    const unlanded = fs.existsSync(preferencesFile())
      ? proposalsOf(userEdits)
      : writeUserEdits(userEdits, run.today);
    for (const id of unlanded) failed.add(id);
  }
  memory.recordConsolidation({
    startedMs: run.startedMs,
    head: run.head,
    model: run.model,
    costUsd: run.costUsd,
    outcome: "ok",
    sent: [...run.sentProposals],
    decided: run.proposals
      .filter((p) => run.sentProposals.has(p.id))
      .map((p) => ({ id: p.id, state: p.verdict, reason: redact(p.reason) })),
    verdicts: run.stale.filter((s) => run.sentStale.has(s.id)),
    edits: bulletEdits,
    unlanded: [...failed],
    today: run.today,
    due: run.due,
  });
}
