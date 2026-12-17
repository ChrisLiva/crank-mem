import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs, positive } from "../cli/args.ts";
import { COMMANDS } from "../cli/commands.ts";
import { parseNamed } from "../cli/code-parse.ts";
import { renderCerebrum } from "../hooks/lib/bullets.ts";
import { anchoredSymbol } from "../hooks/lib/code-graph.ts";
import { readCodeDb } from "../hooks/lib/code-db.ts";
import { CRANK_DIR, errorMessage, loadConfig } from "../hooks/lib/config.ts";
import { commitAtOrBefore, uncappedBudget } from "../hooks/lib/git-changes.ts";
import { ownedPaths } from "../hooks/lib/hook-io.ts";
import { isCommit, localUserId } from "../hooks/lib/identity.ts";
import {
  openStoreForWrite,
  readStore,
  samePosition,
  type DigestInput,
  type Memory,
  type MemoryReader,
  type Position,
  type SessionKey,
} from "../hooks/lib/memory.ts";
import { deleteEntry, readSpool, settleEntry, type SpoolEntry } from "../hooks/lib/spool.ts";
import {
  openPreferencesForWrite,
  preferencesPath,
  type PreferencesWriter,
} from "../hooks/lib/preferences-store.ts";
import { readStopState } from "../hooks/lib/user-state.ts";
import type { Observation } from "../hooks/lib/wire.ts";
import { ownerOf, projectName } from "../hooks/lib/owner.ts";
import { projectRefOf, storeDigestsOn } from "../hooks/lib/registry.ts";
import {
  MAX_SYMBOLS,
  digestRequest,
  type Digest,
  type DigestContext,
  type Shown,
} from "./digest-prompt.ts";
import { route, type EntryShare, type Session, type Share } from "./digest-route.ts";
import { EMBED_MODEL, embed } from "./embedder.ts";
import { byCodeUnit } from "../hooks/lib/indexable.ts";
import { CONSOLIDATE_EVERY_MS, consolidate } from "./consolidate.ts";
import { askClaude, RUN_TIMEOUT_MS } from "./gateway.ts";
import { redact } from "./redact.ts";
import { openTextForWrite, sessionTextOn } from "./text-store.ts";
import { distill } from "./transcript.ts";

// `crank-mem job <stem>`: digest one spool entry's new transcript records,
// split across every owning store: a share to each other project's store
// first, the entry project's digest next, then its session text. Exit 0 settles the entry for this sweep; exit 1 asks
// for a retry after the daemon's backoff, and a rejection short of the limit
// takes that path too.

export const MAX_DELTA_CHARS = 400_000;
export const MIN_DELTA_CHARS = 2_000;

/**
 * A file this small can hold a short session. A larger one whose message records include no conversation
 * record is one the reader cannot follow; with no message record at all, the session closed before its first turn.
 */
const PARK_SIZE = 4096;

/** Rows embedded per digest; rows past it wait for the next digest in the repo. */
const EMBED_BATCH = 200;

/** Earlier rows shown per touched file, and in all, under [EXISTING OBSERVATIONS]. */
const HISTORY_PER_FILE = 5;
const HISTORY_TOTAL = 30;

/** How long the symbol check waits on another process's write lock to code.db. */
const CODE_DB_BUSY_MS = 2000;

/** Rejections before an entry parks: a session the model will not digest must not cost a run every hour. */
const REJECTION_LIMIT = 3;

export async function run(args: string[]): Promise<number> {
  const stem = args[0];
  const item = readSpool().find((i) => i.stem === stem);
  if (!stem || !item) return 0;
  if (readStopState() !== null) return 0;
  const entry = item.entry;
  if (!fs.existsSync(entry.transcriptPath)) {
    deleteEntry(stem);
    return 0;
  }
  const { flags } = parseArgs(args.slice(1), COMMANDS.job.value);
  const timeoutMs = positive(flags["run-timeout-ms"], RUN_TIMEOUT_MS);
  const everyMs = positive(flags["consolidate-every-ms"], CONSOLIDATE_EVERY_MS);

  const opened = openStoreForWrite(entry.projectRoot);
  if (opened.status !== "open") return 1;
  const memory = opened.memory;
  try {
    return await digest(memory, stem, entry, { timeoutMs, everyMs });
  } finally {
    memory.close();
  }
}

async function digest(
  memory: Memory,
  stem: string,
  entry: SpoolEntry,
  opts: { timeoutMs: number; everyMs: number },
): Promise<number> {
  const { timeoutMs } = opts;
  const pos = memory.position(stem);
  const d = distill(entry.transcriptPath, pos, MAX_DELTA_CHARS);
  if (pos === null && unreadable(entry.transcriptPath, d)) {
    settleEntry(stem, entry.updatedAt, "park");
    return 0;
  }
  if (tooSmall(d) || d.next === null) {
    settleEntry(stem, entry.updatedAt, "delete");
    return 0;
  }
  const at: Session = {
    projectRoot: entry.projectRoot,
    cwd: d.cwd ?? entry.projectRoot,
    paths: d.paths,
  };
  const { context, shown } = await digestContext(memory, at);
  const r = await askClaude(digestRequest(d.text, memory.latestSummary(stem), context), {
    timeoutMs,
  });
  if (r.kind === "retry") return 1;
  if (r.kind === "stopped") return 0;
  const session: SessionKey = { id: stem, agent: "claude", transcriptPath: entry.transcriptPath };
  if (r.kind === "rejected") return rejected(memory, session, entry);
  const routed = await anchored(route(stored(r.output), at, shown, ownerOf));
  const base = {
    session,
    next: d.next,
    model: r.model,
    userId: localUserId(),
  };
  const origin = projectRefOf(entry.projectRoot);
  const { written, held } = writeShares(routed.others, {
    ...base,
    origin: origin.name,
    originId: origin.id,
  });
  const own = keptFallbacks(routed.entry, held);
  try {
    if (
      appendEntry(memory, own, {
        ...base,
        head: sessionHead(entry, d.next.timestamp),
        expected: pos,
        costUsd: r.costUsd,
      })
    ) {
      keepText(entry.projectRoot, memory, stem, pos, d.next, d.prose);
      if (!d.truncated) settleEntry(stem, entry.updatedAt, "delete");
      written.push({ root: entry.projectRoot, memory });
    }
    for (const store of written) await upkeep(store.root, store.memory, opts);
  } finally {
    for (const store of written) if (store.memory !== memory) store.memory.close();
  }
  return 0;
}

/**
 * The delta's prose in the project's `sessions.db`, linked to the digest just written. A store that cannot be
 * written or a failed write prints one line and never changes the exit code; a newer store is left alone silently.
 */
function keepText(
  root: string,
  memory: Memory,
  stem: string,
  from: Position | null,
  to: Position,
  prose: string,
): void {
  try {
    if (!sessionTextOn(root)) return;
    const link = memory.latestDigest(stem);
    if (link === null) return;
    const opened = openTextForWrite(root);
    if (opened.status !== "open") {
      if (opened.status !== "newer")
        console.error(`crank-mem: session text skipped (${opened.status})`);
      return;
    }
    try {
      opened.store.keep({ sessionId: stem, from, to }, prose, link);
    } finally {
      opened.store.close();
    }
  } catch (err) {
    console.error(`crank-mem: session text skipped (${errorMessage(err)})`);
  }
}

/** The routed shares with each share's symbols reduced to the ones its project's `code.db` resolves. */
async function anchored(routed: {
  entry: EntryShare;
  others: Share[];
}): Promise<{ entry: EntryShare; others: Share[] }> {
  const entry = await anchorShare(routed.entry);
  const others: Share[] = [];
  for (const share of routed.others) others.push(await anchorShare(share));
  return { entry, others };
}

/**
 * The share with each named symbol replaced by its qualified name in `code.db`, after the named files are parsed.
 * A symbol that resolves to none or several is dropped, and a store that is busy, has no parser or cannot be read
 * keeps none.
 */
async function anchorShare<S extends Share>(share: S): Promise<S> {
  const paths = [
    ...new Set(share.observations.flatMap((o) => (o.symbols ?? []).map((s) => s.path))),
  ];
  if (paths.length === 0) return share;
  const status = await parseShareFiles(share.root, paths);
  const resolved =
    status !== "open"
      ? null
      : readCodeDb(share.root, (db) =>
          db === null
            ? null
            : share.observations.map((o) =>
                (o.symbols ?? []).flatMap((s) => {
                  const qualified = anchoredSymbol(db, s.path, s.qualified);
                  return qualified === null ? [] : [{ ...s, qualified }];
                }),
              ),
        );
  return {
    ...share,
    observations: share.observations.map((o, i) => ({ ...o, symbols: resolved?.[i] ?? [] })),
  };
}

/** `parseNamed`'s status for the share's named files; a throw prints one line and reads as `unreadable`. */
async function parseShareFiles(
  root: string,
  paths: string[],
): Promise<Awaited<ReturnType<typeof parseNamed>>> {
  try {
    const config = loadConfig(path.join(root, CRANK_DIR));
    return await parseNamed(root, config, paths, { busyMs: CODE_DB_BUSY_MS });
  } catch (err) {
    console.error(`crank-mem: symbol check for ${projectName(root)} skipped (${errorCode(err)}).`);
    return "unreadable";
  }
}

/**
 * The commit the session's work sat on: the spool entry's `head` when it is a commit, else the newest first-parent
 * commit of the project's HEAD at or before the transcript's last record; null when git prints none.
 */
function sessionHead(entry: SpoolEntry, endedAt: string): string | null {
  if (isCommit(entry.head)) return entry.head;
  return commitAtOrBefore(entry.projectRoot, Date.parse(endedAt), uncappedBudget());
}

/** A truncated delta is digested however small: its position must move past the record it held back. */
function tooSmall(d: { text: string; truncated: boolean }): boolean {
  return d.text.length < MIN_DELTA_CHARS && !d.truncated;
}

function unreadable(file: string, d: { records: number; messages: number }): boolean {
  return d.records === 0 && d.messages > 0 && fs.statSync(file).size > PARK_SIZE;
}

/**
 * `crank-mem upkeep-job <root>`: the store's upkeep with no digest before it, for proposals and stale
 * flags that the last digest left inside the consolidation window. Exit 1 asks the daemon to hold the project.
 */
export async function runUpkeep(args: string[]): Promise<number> {
  const root = args[0];
  if (root === undefined) {
    console.error(COMMANDS["upkeep-job"].usage);
    return 1;
  }
  if (readStopState() !== null || !storeDigestsOn(root)) return 0;
  const { flags } = parseArgs(args.slice(1), COMMANDS["upkeep-job"].value);
  const opened = openStoreForWrite(root);
  if (opened.status !== "open") return 1;
  const memory = opened.memory;
  try {
    await embedPending(memory);
    maintainQuietly(memory);
    await consolidate(root, memory, {
      timeoutMs: positive(flags["run-timeout-ms"], RUN_TIMEOUT_MS),
      everyMs: positive(flags["consolidate-every-ms"], CONSOLIDATE_EVERY_MS),
    });
    return 0;
  } catch (err) {
    console.error(`crank-mem: consolidation failed (${errorMessage(err)})`);
    return 1;
  } finally {
    memory.close();
  }
}

/** The entry's share with each fallback no owning store holds added to its observations. */
function keptFallbacks(share: EntryShare, held: Set<string>): EntryShare {
  const lost = share.fallbacks.filter((f) => !f.owners.some((o) => held.has(o)));
  return { ...share, observations: [...share.observations, ...lost.map((f) => f.observation)] };
}

/** Record a rejection: exit 1 asks for a retry, and the entry parks at the limit. */
function rejected(memory: Memory, session: SessionKey, entry: SpoolEntry): number {
  if (memory.recordRejection(session) < REJECTION_LIMIT) return 1;
  settleEntry(session.id, entry.updatedAt, "park");
  return 0;
}

/** The entry's share as the session's digest row; true when it was appended. */
function appendEntry(
  memory: Memory,
  share: EntryShare,
  base: Pick<
    DigestInput,
    "session" | "expected" | "next" | "model" | "costUsd" | "userId" | "head"
  >,
): boolean {
  const { summary, observations, proposals, stale, links } = share;
  return (
    memory.appendDigest({
      ...base,
      summary,
      observations,
      proposals,
      stale,
      origin: null,
      originId: null,
      links,
    }) === "appended"
  );
}

/** One written store's embedding, daily pass and consolidation, each failure quiet. */
async function upkeep(
  root: string,
  memory: Memory,
  opts: { timeoutMs: number; everyMs: number },
): Promise<void> {
  await embedPending(memory);
  maintainQuietly(memory);
  await consolidateQuietly(root, memory, opts);
}

/** The daily pass of the project's store and of preferences.db; a failure prints one line and never changes the exit code. */
function maintainQuietly(memory: Memory): void {
  quietly(() => memory.maintain());
  quietly(() => {
    const user = openUserStore();
    try {
      user?.maintain();
    } finally {
      user?.close();
    }
  });
}

function quietly(pass: () => void): void {
  try {
    pass();
  } catch (err) {
    console.error(`crank-mem: maintenance skipped (${errorMessage(err)})`);
  }
}

/** Consolidation after a digest; a failure prints one line and never changes the exit code. */
async function consolidateQuietly(
  root: string,
  memory: Memory,
  opts: { timeoutMs: number; everyMs: number },
): Promise<void> {
  try {
    await consolidate(root, memory, opts);
  } catch (err) {
    console.error(`crank-mem: consolidation skipped (${errorMessage(err)})`);
  }
}

/** The installed projects other than the session's that own a kept path of the delta, by name. */
function otherProjects(
  entry: Session,
  owned: Map<string, string[]>,
): { name: string; root: string }[] {
  return [...owned.keys()]
    .filter((root) => root !== entry.projectRoot)
    .map((root) => ({ name: projectName(root), root }))
    .sort((a, b) => byCodeUnit(a.name, b.name) || byCodeUnit(a.root, b.root));
}

/**
 * Cerebrum's body, the touched projects (session's first, the rest by name; null when no other project is touched),
 * and each project's `storeHistory` rows in that order, HISTORY_TOTAL across all stores. `shown` holds one entry
 * per listed project ("" for the session's), or only "" without [PROJECTS].
 */
async function digestContext(
  memory: Memory,
  entry: Session,
): Promise<{ context: DigestContext; shown: Map<string, Shown> }> {
  const bullets = memory.liveBullets();
  const cerebrum = bullets.length === 0 ? null : renderCerebrum(bullets);
  const owned = ownedPaths(entry.cwd, entry.paths);
  const others = otherProjects(entry, owned);
  const projects =
    others.length === 0
      ? null
      : [
          { name: projectName(entry.projectRoot), root: entry.projectRoot, session: true },
          ...others.map((o) => ({ ...o, session: false })),
        ];
  const existing: DigestContext["existing"] = [];
  const shown = new Map<string, Shown>();
  const show = (key: string, root: string, rows: HistoryRow[]) => {
    shown.set(key, { root, ids: rows.map((o) => o.id) });
    for (const { id, type, title, narrative } of rows)
      existing.push({ handle: `${key}#${id}`, type, title, narrative });
  };
  const files = (root: string) => owned.get(root) ?? [];
  show("", entry.projectRoot, storeHistory(memory, files(entry.projectRoot), HISTORY_TOTAL));
  for (const { name, root } of others) {
    const left = HISTORY_TOTAL - existing.length;
    const rows = await readStore(root, (reader) => storeHistory(reader, files(root), left));
    show(name, root, rows.status === "open" ? rows.value : []);
  }
  return { context: { cerebrum, projects, existing }, shown };
}

type HistoryRow = Pick<Observation, "id" | "type" | "title" | "narrative">;

/** One store's newest non-stale rows about `files`: HISTORY_PER_FILE per file in order, each row once, `limit` in all. */
function storeHistory(reader: MemoryReader, files: string[], limit: number): HistoryRow[] {
  const ids = new Set<number>();
  for (const file of files) {
    for (const line of reader.fileHistory([file], HISTORY_PER_FILE)) {
      if (ids.size >= limit) break;
      ids.add(line.id);
    }
    if (ids.size >= limit) break;
  }
  return reader.get([...ids]);
}

/**
 * Store vectors for the observations and bullets of the store and of `preferences.db` that lack one; a
 * failure leaves them for the next run and never changes the exit code.
 */
async function embedPending(memory: Memory): Promise<void> {
  let user: PreferencesWriter | null = null;
  try {
    user = openUserStore();
    const observations = memory.unembedded(EMBED_MODEL, EMBED_BATCH);
    const bullets = memory.unembeddedBullets(EMBED_MODEL, EMBED_BATCH);
    const preferences = user?.unembeddedBullets(EMBED_MODEL, EMBED_BATCH) ?? [];
    const texts = [...observations, ...bullets, ...preferences].map((r) => r.text);
    if (texts.length === 0) return;
    const vectors = await embed(texts, { remote: false });
    const rowsOf = (rows: { id: number }[], from: number) =>
      rows.map((r, i) => ({ id: r.id, vector: vectors[from + i]! }));
    memory.putVectors(EMBED_MODEL, rowsOf(observations, 0));
    memory.putBulletVectors(EMBED_MODEL, rowsOf(bullets, observations.length));
    user?.putBulletVectors(EMBED_MODEL, rowsOf(preferences, observations.length + bullets.length));
  } catch (err) {
    console.error(`crank-mem: embedding skipped (${errorMessage(err)})`);
  } finally {
    user?.close();
  }
}

/** The user's preferences store opened to write; null, with nothing created, when it does not exist or does not open. */
function openUserStore(): PreferencesWriter | null {
  if (!fs.existsSync(preferencesPath())) return null;
  const opened = openPreferencesForWrite();
  return opened.status === "open" ? opened.store : null;
}

/** The share fields every share of one session carries; each store adds its own position. */
type ShareBase = Pick<DigestInput, "session" | "next" | "model" | "origin" | "originId" | "userId">;

const EMPTY_SUMMARY: DigestInput["summary"] = {
  request: "",
  investigated: "",
  learned: "",
  completed: "",
  next_steps: "",
};

/**
 * Write each other project's share to its store, in order. A project with digests off, or a store that reads as
 * newer, gets none silently; a store that will not open or write gets none with one stderr line. The stores written
 * stay open, in that order, for the caller to close; `held` names every root that now holds its share, including
 * one that already did.
 */
function writeShares(
  shares: Share[],
  base: ShareBase,
): { written: { root: string; memory: Memory }[]; held: Set<string> } {
  const written: { root: string; memory: Memory }[] = [];
  const held = new Set<string>();
  for (const share of shares) {
    if (!loadConfig(path.join(share.root, CRANK_DIR)).digest) continue;
    const head = commitAtOrBefore(share.root, Date.parse(base.next.timestamp), uncappedBudget());
    const result = openAndWrite(share, base, head);
    if (result === null) continue;
    held.add(share.root);
    if (result !== "held") written.push({ root: share.root, memory: result });
  }
  return { written, held };
}

/**
 * The store holding `share`, left open; "held", the store closed, when it already held the share; or null when
 * nothing was written and the store is closed.
 */
function openAndWrite(share: Share, base: ShareBase, head: string | null): Memory | "held" | null {
  let memory: Memory | undefined;
  let kept = false;
  try {
    const opened = openStoreForWrite(share.root);
    if (opened.status === "newer") return null;
    if (opened.status !== "open") {
      shareSkipped(share.root, opened.status);
      return null;
    }
    memory = opened.memory;
    const result = writeShare(memory, share, base, head);
    kept = result === "appended";
    return kept ? memory : result === "held" ? "held" : null;
  } catch (err) {
    shareSkipped(share.root, errorCode(err));
    return null;
  } finally {
    if (!kept) memory?.close();
  }
}

function errorCode(err: unknown): string {
  return (err as NodeJS.ErrnoException | null)?.code ?? errorMessage(err);
}

function shareSkipped(root: string, reason: string): void {
  console.error(`crank-mem: share for ${projectName(root)} skipped (${reason}).`);
}

/** One share as a digest row at cost 0 with an empty summary; "held" when the store already holds `next`. */
function writeShare(
  memory: Memory,
  share: Share,
  base: ShareBase,
  head: string | null,
): "appended" | "held" | "stale" {
  const expected = memory.position(base.session.id);
  if (samePosition(expected, base.next)) return "held";
  return memory.appendDigest({
    ...base,
    head,
    expected,
    costUsd: 0,
    summary: EMPTY_SUMMARY,
    observations: share.observations,
    proposals: share.proposals,
    stale: share.stale,
    links: [],
  });
}

/** The observation's first `MAX_SYMBOLS` symbols whose file is one of the observation's two file lists. */
function namedIn(o: Digest["observations"][number]): NonNullable<typeof o.symbols> {
  const listed = new Set([...o.files_read, ...o.files_modified]);
  return (o.symbols ?? []).filter((s) => listed.has(s.file)).slice(0, MAX_SYMBOLS);
}

/** The model's output with every string redacted and only the proposals with a non-blank bullet. */
function stored(output: Digest): Digest {
  const s = output.summary;
  return {
    summary: {
      request: redact(s.request),
      investigated: redact(s.investigated),
      learned: redact(s.learned),
      completed: redact(s.completed),
      next_steps: redact(s.next_steps),
    },
    observations: output.observations.map((o) => ({
      type: o.type,
      title: redact(o.title),
      narrative: redact(o.narrative),
      facts: o.facts.map(redact),
      files_read: o.files_read.map(redact),
      files_modified: o.files_modified.map(redact),
      symbols: namedIn(o).map((s) => ({ file: redact(s.file), name: redact(s.name) })),
    })),
    proposals: output.proposals
      .map((p) => ({ kind: p.kind, bullet: redact(p.bullet).trim(), project: p.project }))
      .filter((p) => p.bullet !== ""),
    stale: output.stale.map((f) => ({ id: f.id, reason: redact(f.reason) })),
  };
}
