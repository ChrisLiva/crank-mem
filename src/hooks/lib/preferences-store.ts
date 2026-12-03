import * as fs from "node:fs";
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
import { openForRead, unreadableOr, type StoreRead } from "./memory.ts";
import { userVersion } from "./memory-schema.ts";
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
  const mod = sqliteModule();
  if (!mod) return null;
  let db: sqlite.DatabaseSync | null = null;
  try {
    db = openForRead(mod, preferencesPath(home));
    return db === null ? null : userVersion(db);
  } catch {
    return null;
  } finally {
    db?.close();
  }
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

function sqliteModule(): typeof sqlite | undefined {
  return process.getBuiltinModule("node:sqlite") as typeof sqlite | undefined;
}

/**
 * `fn`'s answer over the preferences store, opened to read and closed after; `fn` never runs for a store
 * that does not open, and a SQLite error from `fn` reads as "unreadable".
 */
export function readPreferencesSync<T>(
  fn: (p: PreferencesReader) => T,
  home?: string,
): StoreRead<T> {
  const mod = sqliteModule();
  if (!mod) return { status: "unreadable" };
  let db: sqlite.DatabaseSync | null = null;
  try {
    db = openForRead(mod, preferencesPath(home));
    if (db === null) return { status: "missing" };
    const v = userVersion(db);
    if (v !== PREFERENCES_SCHEMA_VERSION) {
      return { status: v === 0 ? "missing" : v > PREFERENCES_SCHEMA_VERSION ? "newer" : "older" };
    }
    const open = db;
    return {
      status: "open",
      value: fn({
        liveBullets: () => liveBullets(open),
        bulletsById: (ids) => bulletsById(open, ids),
        searchBullets: (query) => searchBullets(open, query),
      }),
    };
  } catch (err) {
    // An open that fails reads as unreadable; `fn` throwing anything but a SQLite error is a bug.
    if (db === null) return { status: "unreadable" };
    return unreadableOr(err);
  } finally {
    db?.close();
  }
}

/** The preferences store opened to write, created or migrated first; the caller closes it. */
export function openPreferencesForWrite(home?: string): PreferencesWrite {
  const mod = sqliteModule();
  if (!mod) return { status: "unreadable" };
  const file = preferencesPath(home);
  let db: sqlite.DatabaseSync | undefined;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    db = new mod.DatabaseSync(file, { timeout: 10000 });
    const v = userVersion(db);
    if (v > PREFERENCES_SCHEMA_VERSION) {
      db.close();
      return { status: "newer" };
    }
    if (v === 0) db.exec("PRAGMA journal_mode=WAL");
    const open = db;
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
    db?.close();
    return { status: "unreadable" };
  }
}

/**
 * `edits` applied in one transaction with no commit to stamp and nothing due. Every bullet stores no
 * proposal: the proposals live in the project's store, so the store gets copies with `proposal` null and
 * each skipped copy comes back as the caller's own edit, which still names its proposal.
 */
function applyPreferenceEdits(
  db: sqlite.DatabaseSync,
  edits: BulletEdit[],
  today: string,
): SkippedEdit[] {
  const copies = edits.map((e): BulletEdit => (e.op === "remove" ? e : { ...e, proposal: null }));
  return transaction(db, () =>
    applyBulletEdits(db, copies, {
      today,
      head: null,
      due: new Set(),
      kinds: ["user_preference"],
    }),
  ).map(({ edit, cause }) => ({ edit: edits[copies.indexOf(edit)]!, cause }));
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
