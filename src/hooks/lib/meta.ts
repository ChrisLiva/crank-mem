import type * as sqlite from "node:sqlite";

// The key/value `meta` table of code.db. A leaf over node:sqlite types so `code-db.ts` and `activity.ts` can both import it.

/** The value stored under `key`; undefined when none is stored. */
export function metaValue(db: sqlite.DatabaseSync, key: string): string | undefined {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row?.value;
}

export function setMeta(db: sqlite.DatabaseSync, key: string, value: string): void {
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, value);
}

export function deleteMeta(db: sqlite.DatabaseSync, key: string): void {
  db.prepare("DELETE FROM meta WHERE key = ?").run(key);
}
