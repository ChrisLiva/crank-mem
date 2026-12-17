import * as fs from "node:fs";
import type * as sqlite from "node:sqlite";
import { createPrivateFile } from "./user-state.ts";
import type { StoreStatus } from "./wire.ts";

// The open-and-version ladder the three migrated stores share. It names no store file: each caller passes
// its path, maps the result to its own status and runs its own migration. `code.db` is rebuilt rather
// than migrated and keeps its own ladder.

/** A read's result: `fn`'s answer over an open store, or the `StoreStatus` it read as. */
export type StoreRead<T> = { status: "open"; value: T } | { status: Exclude<StoreStatus, "open"> };

export function sqliteModule(): typeof sqlite | undefined {
  return process.getBuiltinModule("node:sqlite") as typeof sqlite | undefined;
}

/** A SQLite store's file and its two log files. */
export function storeFiles(file: string): string[] {
  return [file, `${file}-wal`, `${file}-shm`];
}

export function userVersion(db: sqlite.DatabaseSync): number {
  return Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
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

/**
 * A query that failed on a store that opened (a missing table, a damaged page, a lock past the
 * timeout) reads as "unreadable"; any other error is a bug in the reader and propagates.
 */
export function unreadableOr(err: unknown): { status: "unreadable" } {
  if ((err as { code?: unknown } | null)?.code === "ERR_SQLITE_ERROR")
    return { status: "unreadable" };
  throw err;
}

type VersionRange = { current: number; minVersion?: number };

/** The open handle and its `user_version`, or the status a store at that version reads as. */
export type VersionedOpen =
  | { status: "open"; db: sqlite.DatabaseSync; version: number }
  | { status: Exclude<StoreStatus, "open"> };

/**
 * `file` opened to read through `openForRead`: "missing" when absent or at version 0, "newer" above
 * `current`, "older" below `minVersion` (default `current`), "unreadable" when the open throws. Only an
 * "open" result leaves the handle open; the caller closes it.
 */
export function openVersioned(file: string, opts: VersionRange): VersionedOpen {
  const mod = sqliteModule();
  if (!mod) return { status: "unreadable" };
  let db: sqlite.DatabaseSync | null = null;
  try {
    db = openForRead(mod, file);
    if (db === null) return { status: "missing" };
    const version = userVersion(db);
    const status = version === 0 ? "missing" : readStatus(version, opts);
    if (status === null) return { status: "open", db, version };
    db.close();
    return { status };
  } catch {
    db?.close();
    return { status: "unreadable" };
  }
}

function readStatus(version: number, opts: VersionRange): "newer" | "older" | null {
  if (version > opts.current) return "newer";
  return version < (opts.minVersion ?? opts.current) ? "older" : null;
}

/** `fn`'s answer over `file` opened by `openVersioned` and closed after; a SQLite error from `fn` reads as "unreadable" (`unreadableOr`). */
export function readVersioned<T>(
  file: string,
  opts: VersionRange,
  fn: (db: sqlite.DatabaseSync) => T,
): StoreRead<T> {
  const opened = openVersioned(file, opts);
  if (opened.status !== "open") return { status: opened.status };
  try {
    return { status: "open", value: fn(opened.db) };
  } catch (err) {
    return unreadableOr(err);
  } finally {
    opened.db.close();
  }
}

/** `file`'s `user_version`; null when there is no file or it cannot be read. */
export function versionOf(file: string): number | null {
  const mod = sqliteModule();
  if (!mod) return null;
  let db: sqlite.DatabaseSync | null = null;
  try {
    db = openForRead(mod, file);
    return db === null ? null : userVersion(db);
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/**
 * `file` created owner-only if absent (`createPrivateFile`) and opened to write, waiting `busyMs` on a lock:
 * "newer" above `current` (closed), WAL set on a fresh file (version 0). The caller migrates, closes, and
 * maps "failed" to its own status.
 */
export function openVersionedForWrite(
  file: string,
  opts: { current: number; busyMs: number },
):
  | { status: "open"; db: sqlite.DatabaseSync; version: number }
  | { status: "newer" }
  | { status: "failed"; error: unknown } {
  const mod = sqliteModule();
  if (!mod) return { status: "failed", error: new Error("node:sqlite is unavailable") };
  let db: sqlite.DatabaseSync | undefined;
  try {
    createPrivateFile(file);
    db = new mod.DatabaseSync(file, { timeout: opts.busyMs });
    const version = userVersion(db);
    if (version > opts.current) {
      db.close();
      return { status: "newer" };
    }
    if (version === 0) db.exec("PRAGMA journal_mode=WAL");
    return { status: "open", db, version };
  } catch (error) {
    db?.close();
    return { status: "failed", error };
  }
}
