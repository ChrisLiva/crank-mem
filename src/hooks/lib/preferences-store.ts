import * as path from "node:path";
import type * as sqlite from "node:sqlite";
import {
  applyBulletEdits,
  bulletsById,
  bulletTablesDdl,
  importBullets,
  liveBullets,
  putBulletVectors,
  searchBullets,
  unembeddedBullets,
  type Bullet,
  type BulletEdit,
  type BulletQuery,
  type NewBullet,
  type SkippedEdit,
} from "./bullet-store.ts";
import {
  openVersionedForWrite,
  readVersioned,
  userVersion,
  versionOf,
  type StoreRead,
} from "./store-open.ts";
import { dailyUpkeep } from "./store-upkeep.ts";
import { transaction } from "./transaction.ts";
import { crankHome } from "./user-state.ts";

// The user's preferences: <crank home>/preferences.db, one SQLite file shared by every project of
// that home, holding the bullet tables with the one kind `user_preference`.

export const PREFERENCES_DB = "preferences.db";
export const PREFERENCES_SCHEMA_VERSION = 1;

export function preferencesPath(home?: string): string {
  return path.join(home ?? crankHome(), PREFERENCES_DB);
}

/** The store's `user_version`; null when there is no store or it cannot be read. */
export function preferencesVersion(home?: string): number | null {
  return versionOf(preferencesPath(home));
}

export type PreferencesReader = {
  liveBullets(): Bullet[];
  bulletsById(ids: number[]): Bullet[];
  searchBullets(query: BulletQuery): { bullet: Bullet; score: number }[];
};
export type PreferencesWriter = {
  importBullets(bullets: NewBullet[]): number;
  unembeddedBullets(model: string, limit: number): { id: number; text: string }[];
  putBulletVectors(model: string, rows: { id: number; vector: Float32Array }[]): void;
  applyBulletEdits(edits: BulletEdit[], today: string): SkippedEdit[];
  maintain(nowMs?: number): { snapshot: string; deleted: number } | null;
  close(): void;
};
/** migratedFrom: the version the open migrated from (0 for a fresh store), null when it applied no step. */
export type PreferencesWrite =
  | { status: "open"; migratedFrom: number | null; store: PreferencesWriter }
  | { status: "newer" | "unreadable" };

/**
 * `fn`'s answer over the preferences store, opened to read and closed after; `fn` never runs for a store
 * that does not open, and a SQLite error from `fn` reads as "unreadable".
 */
export function readPreferencesSync<T>(
  fn: (p: PreferencesReader) => T,
  home?: string,
): StoreRead<T> {
  return readVersioned(preferencesPath(home), { current: PREFERENCES_SCHEMA_VERSION }, (db) =>
    fn({
      liveBullets: () => liveBullets(db),
      bulletsById: (ids) => bulletsById(db, ids),
      searchBullets: (query) => searchBullets(db, query),
    }),
  );
}

/** The preferences store opened to write, created or migrated first; the caller closes it. */
export function openPreferencesForWrite(home?: string): PreferencesWrite {
  const file = preferencesPath(home);
  const opened = openVersionedForWrite(file, {
    current: PREFERENCES_SCHEMA_VERSION,
    busyMs: 10000,
  });
  if (opened.status === "newer") return { status: "newer" };
  if (opened.status === "failed") return { status: "unreadable" };
  const { db: open, version: v } = opened;
  try {
    const migratedFrom = v === PREFERENCES_SCHEMA_VERSION ? null : migrate(open);
    if (migratedFrom === "newer") {
      open.close();
      return { status: "newer" };
    }
    return {
      status: "open",
      migratedFrom,
      store: {
        importBullets: (bullets) => transaction(open, () => importBullets(open, bullets)),
        unembeddedBullets: (model, limit) => unembeddedBullets(open, model, limit),
        putBulletVectors: (model, rows) =>
          transaction(open, () => putBulletVectors(open, model, rows)),
        applyBulletEdits: (edits, today) => applyPreferenceEdits(open, edits, today),
        maintain: (nowMs = Date.now()) => dailyUpkeep(open, file, nowMs, () => 0),
        close: () => open.close(),
      },
    };
  } catch {
    open.close();
    return { status: "unreadable" };
  }
}

/**
 * `edits` applied in one transaction with no commit to stamp and nothing due. No bullet stores a
 * proposal: the proposals live in the project's store, and each skipped edit comes back still naming its own.
 */
function applyPreferenceEdits(
  db: sqlite.DatabaseSync,
  edits: BulletEdit[],
  today: string,
): SkippedEdit[] {
  return transaction(db, () =>
    applyBulletEdits(db, edits, {
      today,
      head: null,
      due: new Set(),
      kinds: ["user_preference"],
      storeProposal: false,
    }),
  );
}

/** The one step, under a write lock that re-reads the version a racing process may have moved. */
function migrate(db: sqlite.DatabaseSync): number | null | "newer" {
  return transaction(db, () => {
    const v = userVersion(db);
    if (v >= PREFERENCES_SCHEMA_VERSION) return v > PREFERENCES_SCHEMA_VERSION ? "newer" : null;
    db.exec(bulletTablesDdl(["user_preference"]));
    db.exec(`PRAGMA user_version = ${PREFERENCES_SCHEMA_VERSION}`);
    return v;
  });
}
