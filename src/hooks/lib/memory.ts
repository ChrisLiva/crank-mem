import * as fs from "node:fs";
import * as path from "node:path";
import type * as sqlite from "node:sqlite";
import {
  bulletsById,
  hasBullets,
  importBullets,
  liveBullets,
  putBulletVectors,
  searchBullets,
  unembeddedBullets,
  type Bullet,
  type BulletEdit,
  type BulletKind,
  type BulletQuery,
  type NewBullet,
  type SkippedEdit,
} from "./bullet-store.ts";
import { otherNames, withOtherNames } from "./code-graph.ts";
import { GRAPH_READ_BUSY_MS } from "./code-db.ts";
import { errorMessage } from "./config.ts";
import { localUserId } from "./identity.ts";
import { createPrivateFile } from "./user-state.ts";
import * as queries from "./memory-read.ts";
import { isInstalled, storeDir } from "./owner.ts";
import {
  migrate,
  reresolveIds,
  SCHEMA_VERSION,
  userVersion,
  type StepContext,
} from "./memory-schema.ts";
import * as searching from "./memory-search.ts";
import * as writes from "./memory-write.ts";
import { idOfName, projectResolver } from "./registry.ts";
import type { Neighbour } from "./related-files.ts";
import { isLasting, saveCurrentStore, snapshotBeforeMigration } from "./store-upkeep.ts";
import { transaction } from "./transaction.ts";
import type {
  ConsolidationOutcome,
  ConsolidationRow,
  Observation,
  ObservationLine,
  ObservationType,
  ProposalKind,
  ProposalRow,
  ProposalState,
  StaleRow,
  StoreStatus,
} from "./wire.ts";

// The memory store: <project>/.crank/memory.db, one SQLite file per project
// holding digests and their observations. node:sqlite loads through
// process.getBuiltinModule on each open, so a runtime without it degrades to
// "unreadable" instead of failing at import time.

export { samePosition } from "./memory-write.ts";

export const MEMORY_FILE = "memory.db";
export type MemoryReader = Omit<
  Memory,
  | "appendDigest"
  | "recordRejection"
  | "putVectors"
  | "putBulletVectors"
  | "recordConsolidation"
  | "maintain"
  | "importBullets"
  | "addLinks"
  | "withOwnSessions"
>;
export type MemoryRead =
  | { status: "open"; memory: MemoryReader }
  | { status: Exclude<StoreStatus, "open"> };
/** migratedFrom: the version the open migrated from (0 for a fresh store), null when it applied no step. */
export type MemoryWrite =
  | { status: "open"; memory: Memory; migratedFrom: number | null }
  | { status: "newer" | "unreadable" }
  | { status: "unmigrated"; detail: string };
/** A read's result: `fn`'s answer over an open store, or the `StoreStatus` it read as. */
export type StoreRead<T> = { status: "open"; value: T } | { status: Exclude<StoreStatus, "open"> };
/** A stored project name whose refs reach no installed project, with the count of refs and links that name it. */
type OrphanedProject = { name: string; refs: number };
export type StoreMigration =
  | { status: "absent" | "newer" }
  | { status: "current"; orphans: OrphanedProject[] }
  | { status: "migrated"; from: number; to: number; orphans: OrphanedProject[] }
  | { status: "failed"; detail: string };

/** A project as a store names it: its name when written, and its id when it had one. */
export type ProjectRef = { name: string; id: string | null };
export type Position = { uuid: string; timestamp: string };
/** A session with an own digest and a stored position, with the transcript it was digested from. */
export type OwnSession = { id: string; transcriptPath: string; position: Position };
export type SessionKey = { id: string; agent: "claude"; transcriptPath: string };
export type DigestSummary = {
  request: string;
  investigated: string;
  learned: string;
  completed: string;
  next_steps: string;
};
export type NewObservation = {
  type: ObservationType;
  title: string;
  narrative: string;
  facts: string[];
  filesRead: string[];
  filesModified: string[];
  /** Files of other projects this observation cites, by project name and by the id its config held at write time. */
  refs: { project: string; projectId: string | null; path: string; kind: "read" | "modified" }[];
  /**
   * Symbols this observation names in this store's project. `qualified` is the name the model wrote until the
   * digest job resolves it against `code.db`, which keeps only the ones it resolves.
   */
  symbols?: { path: string; qualified: string }[];
};
export type DigestInput = {
  session: SessionKey;
  expected: Position | null;
  next: Position;
  model: string;
  costUsd: number;
  summary: DigestSummary;
  observations: NewObservation[];
  proposals: { kind: ProposalKind; bullet: string }[];
  stale: { id: number; reason: string }[];
  /** The project whose digest this row shares, null for the store's own digest. */
  origin: string | null;
  /** The id `origin`'s project held at write time, null when it had none. */
  originId: string | null;
  /** The commit the session's work sat on, null when none could be found. */
  head: string | null;
  /** The projects this digest's session also worked in. */
  links: ProjectRef[];
  /** The local user's id, stamped on the session row when it has none; null when none could be made. */
  userId: string | null;
};
/** A search result with its fused reciprocal-rank score, above 0. */
type SearchHit = { line: ObservationLine; score: number };
export type SearchQuery = {
  text: string;
  vector: { model: string; values: Float32Array } | null;
  limit: number;
  type: ObservationType | null;
  sinceMs: number | null;
  /** Rows linked to any of these paths or the other names of their files; null means no file filter. */
  files: string[] | null;
  stale: boolean;
  /**
   * Files whose linked rows form the graph list, ranked by the weight the files pass on; both empty means no
   * graph list. A store opened by root gives each seed and neighbour its file's other names, which share its
   * weight, so a renamed file counts once.
   */
  related: { seeds: string[]; neighbours: Neighbour[] };
};
type MemoryStats = {
  observations: number;
  unembedded: number;
  lastDigestMs: number | null;
  costUsdSince: number;
  pendingProposals: number;
  staleRows: number;
  lastConsolidation: { startedMs: number; outcome: ConsolidationOutcome } | null;
};
export type PendingWork = {
  proposals: { id: number; kind: ProposalKind; bullet: string }[];
  stale: { id: number; title: string; narrative: string; reason: string }[];
  lastStartMs: number | null;
  /** When the newest ok run started, null before any. */
  lastOkMs: number | null;
  /** The commit that run recorded; null before any ok run, and for one that predates the column or ran outside git. */
  lastOkHead: string | null;
};
/** Each upkeep event at or after a time, as its timestamp, with list-price cost where the event has one. */
export type ActivityEvents = {
  digests: { atMs: number; costUsd: number }[];
  observations: number[];
  consolidations: { atMs: number; costUsd: number }[];
  decisions: { atMs: number; state: "accepted" | "rejected" }[];
  staleFlags: number[];
};
type RunBase = {
  startedMs: number;
  model: string | null;
  costUsd: number;
  /** HEAD when the run began; absent or null outside git. */
  head?: string | null;
};
type ConsolidationRecord =
  | (RunBase & {
      outcome: "ok";
      sent: number[];
      decided: { id: number; state: "accepted" | "rejected"; reason: string }[];
      verdicts: { id: number; verdict: "confirmed" | "cleared" }[];
      edits: BulletEdit[];
      /** The proposals whose edit did not land before this write: an accepted verdict on one stays pending. */
      unlanded?: number[];
      /** The local date the edits stamp their bullets with. */
      today: string;
      /** The bullets the run checked against the code: each one no applied edit archived is restamped. */
      due: ReadonlySet<number>;
    })
  | (RunBase & { outcome: "rejected" | "retry" | "stopped"; sent: number[] })
  | (RunBase & { outcome: "conflict" });

export interface Memory {
  position(sessionId: string): Position | null;
  latestSummary(sessionId: string): DigestSummary | null;
  /** The session's newest own digest (not a share): its id and when it was written; null when it has none. */
  latestDigest(sessionId: string): { id: number; createdAt: number } | null;
  /** Each session with an own digest and a stored position: its transcript and position, oldest position first. */
  ownSessions(): OwnSession[];
  /** Runs `fn` over `ownSessions()` while holding the store's write lock, so no digest is appended until it returns. */
  withOwnSessions<T>(fn: (sessions: OwnSession[]) => T): T;
  appendDigest(input: DigestInput): "appended" | "stale";
  recordRejection(session: SessionKey): number;
  unembedded(model: string, limit: number): { id: number; text: string }[];
  putVectors(model: string, rows: { id: number; vector: Float32Array }[]): void;
  hasVectors(model: string): boolean;
  search(query: SearchQuery): SearchHit[];
  /** Lines newest first by `(created_at, id)`, strictly older than `before` when it is set. */
  list(
    q: Pick<SearchQuery, "limit" | "type" | "files" | "stale"> & {
      before: { createdAtMs: number; id: number } | null;
    },
  ): ObservationLine[];
  timeline(id: number, depth: number): ObservationLine[] | null;
  get(ids: number[]): Observation[];
  recent(limit: number): ObservationLine[];
  latestNextSteps(): string | null;
  /** Lines on any of `relPaths` or the other names of their files (see `namesOf`), newest first. */
  fileHistory(relPaths: string[], limit: number): ObservationLine[];
  /** Lines anchored to any of `symbols` (a path, under any of its file's names, and a qualified name), newest first, created before `beforeMs` when it is set. */
  symbolHistory(
    symbols: { path: string; qualified: string }[],
    limit: number,
    beforeMs: number | null,
  ): ObservationLine[];
  /** Each existing id's dedupe key (normalized title and narrative), equal across stores for equal text. */
  contentHashes(ids: number[]): Map<number, string>;
  /**
   * `relPaths` deduped in order, then every other name of their files in code-unit order. Only a store opened by
   * root knows renames (`readStore`, `readStoreSync`, `openStoreForWrite`); `openMemory` on a bare file returns
   * `relPaths` deduped, and matches every path exactly.
   */
  namesOf(relPaths: string[]): string[];
  /** Distinct projects in the stored links and the observations' refs, sorted by name then id. */
  links(): ProjectRef[];
  /** Other projects' files cited by observations on any of `relPaths` or their files' other names, by the newest citing observation first. */
  pairedPaths(
    relPaths: string[],
    limit: number,
  ): { project: string; projectId: string | null; path: string }[];
  /** Each distinct commit the digests were anchored to, in no order; a stored value is unchecked text. */
  digestHeads(): string[];
  stats(model: string, sinceMs: number): MemoryStats;
  /** Pending proposals and unreviewed stale rows, oldest first; `limit` caps each list. */
  pending(limit: number): PendingWork;
  /** Proposals newest first by id, in `state` when it is set, with ids below `beforeId` when it is set. */
  proposalRows(q: {
    state: ProposalState | null;
    beforeId: number | null;
    limit: number;
  }): ProposalRow[];
  /** Observations flagged stale, newest flag first by `(stale_at, id)`, strictly older than `before` when it is set. */
  staleRows(q: { before: { staleAtMs: number; id: number } | null; limit: number }): StaleRow[];
  /** Consolidation runs newest first by id, with ids below `beforeId` when it is set. */
  consolidationRows(q: { beforeId: number | null; limit: number }): ConsolidationRow[];
  activity(sinceMs: number): ActivityEvents;
  /** The bullets not archived, oldest first: by when each was stored, then by id. */
  liveBullets(): Bullet[];
  /** True when the store holds any bullet row, live or archived. */
  hasBullets(): boolean;
  /** The bullets of `ids`, live or archived, in `ids` order; an unknown id has none. */
  bulletsById(ids: number[]): Bullet[];
  /** Live bullets matching the query, by fused score; equal scores to the newest. */
  searchBullets(query: BulletQuery): { bullet: Bullet; score: number }[];
  /** Inserts the bullets whose text no stored bullet or earlier one of the call matches, and returns how many. */
  importBullets(bullets: NewBullet[]): number;
  /** The live bullets with no vector for `model`, by id, at most `limit`. */
  unembeddedBullets(model: string, limit: number): { id: number; text: string }[];
  putBulletVectors(model: string, rows: { id: number; vector: Float32Array }[]): void;
  /** Records each project as linked, as a digest's links are, with the time of the call. */
  addLinks(links: { name: string; id: string }[]): void;
  recordConsolidation(run: ConsolidationRecord): SkippedEdit[];
  /** The daily pass: see store-upkeep's `dailyUpkeep`. */
  maintain(nowMs?: number): { snapshot: string; deleted: number } | null;
  close(): void;
}

/**
 * The store for the project at `root`. A linked worktree shares its main checkout's store
 * when that checkout is installed (`owner.ts` → `storeDir`).
 */
export function memoryPath(root: string): string {
  return path.join(storeDir(root), MEMORY_FILE);
}

/**
 * Opens a store to read, or returns null when the file is missing (node:sqlite creates a missing file on open).
 * Read-write: under bun a read-only open of a closed WAL store with no -shm fails.
 */
export function openForRead(mod: typeof sqlite, file: string): sqlite.DatabaseSync | null {
  if (!fs.existsSync(file)) return null;
  const db = new mod.DatabaseSync(file, { timeout: 200 });
  try {
    db.exec("PRAGMA query_only=ON");
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

/** Each given path's other names; a path with none has no entry. */
type RenameGroups = (paths: string[]) => Map<string, string[]>;

const NO_RENAMES: RenameGroups = () => new Map();

/**
 * Answers `root`'s renames for one handle. Each path is looked up once, a failed lookup included, so a
 * hook's reads on one handle wait on `code.db` once per path however many reads follow.
 */
function renamesOf(root: string, busyMs: number): RenameGroups {
  const known = new Map<string, string[]>();
  return (paths) => {
    const fresh = [...new Set(paths)].filter((p) => !known.has(p));
    if (fresh.length > 0) {
      const found = otherNames(root, fresh, busyMs);
      for (const p of fresh) known.set(p, found.get(p) ?? []);
    }
    return new Map(
      paths.flatMap((p): [string, string[]][] => {
        const names = known.get(p)!;
        return names.length === 0 ? [] : [[p, names]];
      }),
    );
  };
}

export function openMemory(file: string, mode: "read", renames?: RenameGroups): MemoryRead;
export function openMemory(file: string, mode: "write", renames?: RenameGroups): MemoryWrite;
export function openMemory(
  file: string,
  mode: "read" | "write",
  renames: RenameGroups = NO_RENAMES,
): MemoryRead | MemoryWrite {
  const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite | undefined;
  if (!mod) return { status: "unreadable" };
  const read = mode === "read";
  let db: sqlite.DatabaseSync | undefined;
  try {
    if (read) {
      const opened = openForRead(mod, file);
      if (opened === null) return { status: "missing" };
      db = opened;
    } else {
      createPrivateFile(file);
      db = new mod.DatabaseSync(file, { timeout: 10000 });
    }
    const v = userVersion(db);
    if (v > SCHEMA_VERSION) {
      db.close();
      return { status: "newer" };
    }
    return read ? readerAt(db, file, v, renames) : writerAt(db, file, v, renames);
  } catch {
    db?.close();
    return { status: "unreadable" };
  }
}

/** The reader over `db` at user_version `v`, at most SCHEMA_VERSION; an older store closes `db`. */
function readerAt(
  db: sqlite.DatabaseSync,
  file: string,
  v: number,
  renames: RenameGroups,
): MemoryRead {
  if (v < SCHEMA_VERSION) {
    db.close();
    return { status: v === 0 ? "missing" : "older" };
  }
  return { status: "open", memory: createMemory(db, file, renames) };
}

/** The registry's id for a project name; a store beside no `.crank/config.json` resolves none. */
function idResolver(file: string): (name: string) => string | null {
  return isInstalled(path.dirname(path.dirname(file))) ? idOfName : () => null;
}

/** What a migration step may ask of the registry and `user.json`; a fresh store holds no session to stamp. */
function stepContext(file: string, fresh: boolean): StepContext {
  return { idOf: idResolver(file), userId: fresh ? null : localUserId() };
}

/** The writer over `db` at user_version `v`, at most SCHEMA_VERSION, migrated first when older. */
function writerAt(
  db: sqlite.DatabaseSync,
  file: string,
  v: number,
  renames: RenameGroups,
): MemoryWrite {
  if (v === SCHEMA_VERSION)
    return { status: "open", memory: createMemory(db, file, renames), migratedFrom: null };
  if (v === 0) {
    db.exec("PRAGMA journal_mode=WAL");
  } else {
    // VACUUM INTO cannot run inside migrate's transaction, so the snapshot comes first.
    try {
      snapshotBeforeMigration(db, file, v);
    } catch (err) {
      db.close();
      return { status: "unmigrated", detail: errorMessage(err) };
    }
  }
  const from = migrate(db, stepContext(file, v === 0));
  if (from === "newer") {
    db.close();
    return { status: "newer" };
  }
  return { status: "open", memory: createMemory(db, file, renames), migratedFrom: from };
}

/**
 * A query that failed on a store that opened (a missing table, a damaged page, a lock past the
 * timeout) reads as "unreadable"; any other error is a bug in the reader and propagates.
 */
export function unreadableOr(err: unknown): { status: "unreadable" } {
  if ((err as { code?: unknown } | null)?.code === "ERR_SQLITE_ERROR")
    return { status: "unreadable" };
  throw err;
}

/**
 * `fn`'s answer over the store of the project at `root`, opened to read and closed after; `fn` never
 * runs for a store that does not open, and a SQLite error from `fn` reads as "unreadable". An async
 * `fn` fails to compile: the store closes before it settles. The handle applies `root`'s renames to
 * the paths it is asked about, waiting at most `busyMs` on `<root>/.crank/code.db` for them; a
 * `code.db` it cannot read leaves paths as written.
 */
export function readStoreSync<T>(
  root: string,
  fn: (memory: MemoryReader) => T extends PromiseLike<unknown> ? never : T,
  busyMs = GRAPH_READ_BUSY_MS,
): StoreRead<T> {
  const opened = openMemory(memoryPath(root), "read", renamesOf(root, busyMs));
  if (opened.status !== "open") return { status: opened.status };
  try {
    return { status: "open", value: fn(opened.memory) };
  } catch (err) {
    return unreadableOr(err);
  } finally {
    opened.memory.close();
  }
}

/** `readStoreSync` for an `fn` that may await. */
export async function readStore<T>(
  root: string,
  fn: (memory: MemoryReader) => T | Promise<T>,
  busyMs = GRAPH_READ_BUSY_MS,
): Promise<StoreRead<T>> {
  const opened = openMemory(memoryPath(root), "read", renamesOf(root, busyMs));
  if (opened.status !== "open") return { status: opened.status };
  try {
    return { status: "open", value: await fn(opened.memory) };
  } catch (err) {
    return unreadableOr(err);
  } finally {
    opened.memory.close();
  }
}

/** The store's status, "open" only when it answers a query. */
export function storeStatus(root: string): StoreStatus {
  return readStoreSync(root, (memory) => memory.recent(1)).status;
}

/** The store's `user_version`, newer or older than this code's; null when there is no store or it cannot be read. */
export function storeVersion(root: string): number | null {
  const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite | undefined;
  if (!mod) return null;
  let db: sqlite.DatabaseSync | null = null;
  try {
    db = openForRead(mod, memoryPath(root));
    return db === null ? null : userVersion(db);
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/** The project's store opened to write, created or migrated first, with `readStoreSync`'s rename rule; the caller closes it. */
export function openStoreForWrite(root: string, busyMs = GRAPH_READ_BUSY_MS): MemoryWrite {
  return openMemory(memoryPath(root), "write", renamesOf(root, busyMs));
}

/**
 * Fills the null project ids `idOf` now answers, and lists each stored name whose refs and links
 * reach no installed project (`registry.ts` → `projectResolver`), with its row count.
 */
function settleRefs(storeFile: string, idOf: (name: string) => string | null): OrphanedProject[] {
  const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite | undefined;
  if (!mod) throw new Error("node:sqlite is unavailable");
  const db = new mod.DatabaseSync(storeFile, { timeout: 10000 });
  try {
    return transaction(db, () => {
      reresolveIds(db, idOf);
      const resolve = projectResolver();
      const rows = db
        .prepare(
          `SELECT name, id, SUM(n) AS n FROM (
             SELECT project AS name, project_id AS id, COUNT(*) AS n FROM observation_refs GROUP BY 1, 2
             UNION ALL SELECT project, project_id, COUNT(*) FROM project_links GROUP BY 1, 2)
           GROUP BY name, id ORDER BY name`,
        )
        .all() as { name: string; id: string | null; n: number }[];
      const byName = new Map<string, number>();
      for (const r of rows)
        if (resolve({ name: r.name, id: r.id }) === null)
          byName.set(r.name, (byName.get(r.name) ?? 0) + Number(r.n));
      return [...byName].map(([name, refs]) => ({ name, refs }));
    });
  } finally {
    db.close();
  }
}

/**
 * Brings an existing store to the current schema (snapshotting a version-n store first) and fills
 * the project ids that registrations since the last call now answer; never creates a store.
 */
export function migrateStore(root: string): StoreMigration {
  const storeFile = memoryPath(root);
  if (!fs.existsSync(storeFile)) return { status: "absent" };
  const opened = openMemory(storeFile, "write");
  switch (opened.status) {
    case "open": {
      opened.memory.close();
      const from = opened.migratedFrom;
      let orphans: OrphanedProject[];
      try {
        orphans = settleRefs(storeFile, idResolver(storeFile));
      } catch (err) {
        return { status: "failed", detail: errorMessage(err) };
      }
      return from === null
        ? { status: "current", orphans }
        : { status: "migrated", from, to: SCHEMA_VERSION, orphans };
    }
    case "newer":
      return { status: "newer" };
    case "unmigrated":
      return { status: "failed", detail: opened.detail };
    case "unreadable":
      return { status: "failed", detail: "unreadable" };
  }
}

/** A restore retries every RESTORE_RETRY_MS for RESTORE_WAIT_MS, unless the error is one no retry clears (isLasting). */
const RESTORE_WAIT_MS = 10_000;
const RESTORE_RETRY_MS = 100;

/** Why a snapshot cannot be restored, or null when it passes the integrity check at a version this code reads or migrates. */
function snapshotProblem(src: sqlite.DatabaseSync, maxVersion: number): string | null {
  try {
    const check = String(Object.values(src.prepare("PRAGMA integrity_check").get() ?? {})[0]);
    if (check !== "ok") return `integrity_check: ${check}`;
    const v = userVersion(src);
    return v < 1 || v > maxVersion ? `user_version ${v} is not 1 to ${maxVersion}` : null;
  } catch (err) {
    return errorMessage(err);
  }
}

/**
 * Copies `snapshotFile` over `storeFile`, first saving the current store as a daily snapshot; the snapshot's
 * `user_version` must be 1 to `maxVersion`. savedAs: where the current store was saved or moved before the copy, null when
 * there was none; a `busy` or `failed` result carries it too.
 */
export async function restoreMemory(
  storeFile: string,
  snapshotFile: string,
  maxVersion: number,
): Promise<
  | { status: "restored"; savedAs: string | null }
  | { status: "invalid"; detail: string }
  | { status: "busy" | "failed"; detail: string; savedAs: string | null }
> {
  const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite | undefined;
  if (!mod) throw new Error("node:sqlite is unavailable");
  let src: sqlite.DatabaseSync;
  try {
    const opened = openForRead(mod, snapshotFile);
    if (opened === null) return { status: "invalid", detail: "unable to open database file" };
    src = opened;
  } catch (err) {
    return { status: "invalid", detail: errorMessage(err) };
  }
  try {
    const problem = snapshotProblem(src, maxVersion);
    if (problem !== null) return { status: "invalid", detail: problem };
    const savedAs = saveCurrentStore(mod, storeFile);
    const firstMs = Date.now();
    for (;;) {
      try {
        await mod.backup(src, storeFile);
        break;
      } catch (err) {
        if (isLasting(err)) return { status: "failed", detail: errorMessage(err), savedAs };
        if (Date.now() - firstMs >= RESTORE_WAIT_MS)
          return {
            status: "busy",
            detail: `${path.basename(storeFile)} stayed locked for 10 s`,
            savedAs,
          };
        await new Promise((resolve) => setTimeout(resolve, RESTORE_RETRY_MS));
      }
    }
    const db = new mod.DatabaseSync(storeFile);
    try {
      db.exec("PRAGMA journal_mode=WAL");
    } finally {
      db.close();
    }
    return { status: "restored", savedAs };
  } finally {
    src.close();
  }
}

/** The one renderer of `#<id> <YYYY-MM-DD> <type> [stale] <title>`, dated in local time; `[stale]` only on a flagged row. */
export function formatLine(line: ObservationLine): string {
  return `#${line.id} ${localDate(line.createdAtMs)} ${line.type} ${line.stale ? "[stale] " : ""}${line.title}`;
}

export const BULLET_TYPES: Record<BulletKind, "convention" | "memory" | "preference"> = {
  project_convention: "convention",
  memory: "memory",
  user_preference: "preference",
};

/** `<handle> <YYYY-MM-DD> <convention|memory|preference> <text>`, dated in local time; `handle` is `#b12`, or `<name>#b12` in another project's store. */
export function formatBulletLine(bullet: Bullet, handle: string): string {
  return `${handle} ${localDate(bullet.createdAtMs)} ${BULLET_TYPES[bullet.kind]} ${bullet.text}`;
}

const HANDLE = /^(?:(?<project>[A-Za-z0-9._-]+)?#)?(?<kind>[but])?(?<id>\d+)$/;

const HANDLE_KINDS = { b: "bullet", u: "preference", t: "passage" } as const;

/**
 * The one parser of a row handle: `209` and `#209` name the current project (`""`), `<name>#209` names `<name>`;
 * a `b` before the id makes a bullet handle, a `t` a session-text passage handle and a `u` a user-preference
 * handle, which names no project; else null.
 */
export function parseHandle(text: string): {
  project: string;
  id: number;
  kind: "observation" | "bullet" | "preference" | "passage";
} | null {
  const m = HANDLE.exec(text);
  if (!m?.groups) return null;
  const { project = "", kind, id } = m.groups;
  if (kind === "u" && project !== "") return null;
  return {
    project,
    id: Number(id),
    kind: kind === undefined ? "observation" : HANDLE_KINDS[kind as keyof typeof HANDLE_KINDS],
  };
}

/** `YYYY-MM-DD` of an epoch time in the local zone. */
export function localDate(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function createMemory(db: sqlite.DatabaseSync, file: string, renames: RenameGroups): Memory {
  const namesOf = (relPaths: string[]): string[] => withOtherNames(relPaths, renames(relPaths));
  return {
    position: (sessionId) => queries.position(db, sessionId),
    latestSummary: (sessionId) => queries.latestSummary(db, sessionId),
    latestDigest: (sessionId) => queries.latestDigest(db, sessionId),
    ownSessions: () => queries.ownSessions(db),
    withOwnSessions: (fn) => transaction(db, () => fn(queries.ownSessions(db))),
    appendDigest: (input) => writes.appendDigest(db, input),
    recordRejection: (session) => writes.recordRejection(db, session),
    unembedded: (model, limit) => queries.unembedded(db, model, limit),
    putVectors: (model, rows) => writes.putVectors(db, model, rows),
    hasVectors: (model) => queries.hasVectors(db, model),
    search: (query) => {
      const { seeds, neighbours } = query.related;
      const names = renames([...seeds, ...neighbours.map((n) => n.path)]);
      return searching.search(
        db,
        { ...query, files: query.files === null ? null : namesOf(query.files) },
        names,
      );
    },
    list: (q) => queries.list(db, { ...q, files: q.files === null ? null : namesOf(q.files) }),
    timeline: (id, depth) => queries.timeline(db, id, depth),
    get: (ids) => queries.get(db, ids),
    recent: (limit) => queries.recent(db, limit),
    latestNextSteps: () => queries.latestNextSteps(db),
    fileHistory: (relPaths, limit) => queries.fileHistory(db, namesOf(relPaths), limit),
    symbolHistory: (symbols, limit, beforeMs) =>
      queries.symbolHistory(
        db,
        symbols.map((s) => ({ paths: namesOf([s.path]), qualified: s.qualified })),
        limit,
        beforeMs,
      ),
    namesOf,
    contentHashes: (ids) => queries.contentHashes(db, ids),
    links: () => queries.links(db),
    pairedPaths: (relPaths, limit) => queries.pairedPaths(db, namesOf(relPaths), limit),
    digestHeads: () => queries.digestHeads(db),
    stats: (model, sinceMs) => queries.stats(db, model, sinceMs),
    pending: (limit) => queries.pending(db, limit),
    proposalRows: (q) => queries.proposalRows(db, q),
    staleRows: (q) => queries.staleRows(db, q),
    consolidationRows: (q) => queries.consolidationRows(db, q),
    activity: (sinceMs) => queries.activity(db, sinceMs),
    liveBullets: () => liveBullets(db),
    hasBullets: () => hasBullets(db),
    bulletsById: (ids) => bulletsById(db, ids),
    searchBullets: (query) => searchBullets(db, query),
    importBullets: (bullets) => transaction(db, () => importBullets(db, bullets)),
    unembeddedBullets: (model, limit) => unembeddedBullets(db, model, limit),
    putBulletVectors: (model, rows) => transaction(db, () => putBulletVectors(db, model, rows)),
    addLinks: (links) => transaction(db, () => writes.addLinks(db, links)),
    recordConsolidation: (run) => writes.recordConsolidation(db, run),
    maintain: (nowMs) => writes.maintain(db, file, nowMs),
    close: () => db.close(),
  };
}
