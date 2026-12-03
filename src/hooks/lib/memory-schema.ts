import type * as sqlite from "node:sqlite";
import { bulletTablesDdl } from "./bullet-store.ts";
import { transaction } from "./transaction.ts";

// memory.db's schema: one forward step per version, applied by `migrate`.

export const SCHEMA_VERSION = 8;

const SCHEMA_V1 = `
CREATE TABLE sessions (
  id TEXT PRIMARY KEY, agent TEXT NOT NULL, transcript_path TEXT NOT NULL,
  position_uuid TEXT, position_ts TEXT, rejections INTEGER NOT NULL DEFAULT 0);
CREATE TABLE digests (
  id INTEGER PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
  created_at INTEGER NOT NULL, model TEXT NOT NULL, cost_usd REAL NOT NULL,
  request TEXT NOT NULL, investigated TEXT NOT NULL, learned TEXT NOT NULL,
  completed TEXT NOT NULL, next_steps TEXT NOT NULL);
CREATE TABLE observations (
  id INTEGER PRIMARY KEY, digest_id INTEGER NOT NULL REFERENCES digests(id),
  type TEXT NOT NULL CHECK (type IN ('bugfix','feature','refactor','change','discovery','decision')),
  title TEXT NOT NULL, narrative TEXT NOT NULL, facts TEXT NOT NULL,
  content_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
CREATE TABLE observation_files (
  path TEXT NOT NULL, observation_id INTEGER NOT NULL REFERENCES observations(id),
  kind TEXT NOT NULL CHECK (kind IN ('read','modified')),
  PRIMARY KEY (path, observation_id, kind)) WITHOUT ROWID;
CREATE TABLE observation_vectors (
  observation_id INTEGER PRIMARY KEY REFERENCES observations(id),
  model TEXT NOT NULL, vector BLOB NOT NULL);
CREATE VIRTUAL TABLE observations_fts USING fts5(
  title, narrative, facts, content='observations', content_rowid='id',
  tokenize='porter unicode61');
CREATE TRIGGER observations_ai AFTER INSERT ON observations BEGIN
  INSERT INTO observations_fts(rowid, title, narrative, facts) VALUES (new.id, new.title, new.narrative, new.facts);
END;
CREATE TRIGGER observations_ad AFTER DELETE ON observations BEGIN
  INSERT INTO observations_fts(observations_fts, rowid, title, narrative, facts)
    VALUES ('delete', old.id, old.title, old.narrative, old.facts);
END;
`;

const SCHEMA_V2 = `
ALTER TABLE observations ADD COLUMN stale_at INTEGER;
ALTER TABLE observations ADD COLUMN stale_reason TEXT CHECK ((stale_at IS NULL) = (stale_reason IS NULL));
ALTER TABLE observations ADD COLUMN stale_reviewed INTEGER NOT NULL DEFAULT 0;
CREATE INDEX observations_stale_at ON observations(stale_at) WHERE stale_at IS NOT NULL;
CREATE TABLE proposals (
  id INTEGER PRIMARY KEY, digest_id INTEGER NOT NULL REFERENCES digests(id),
  kind TEXT NOT NULL CHECK (kind IN ('preference','memory')),
  bullet TEXT NOT NULL, bullet_hash TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','accepted','rejected','expired')),
  attempts INTEGER NOT NULL DEFAULT 0, reason TEXT,
  created_at INTEGER NOT NULL, decided_at INTEGER);
CREATE TABLE consolidations (
  id INTEGER PRIMARY KEY, started_at INTEGER NOT NULL, finished_at INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('ok','conflict','rejected','retry','stopped')),
  model TEXT, cost_usd REAL NOT NULL DEFAULT 0);
`;

const SCHEMA_V3 = `
ALTER TABLE digests ADD COLUMN origin TEXT;
CREATE TABLE observation_refs (
  observation_id INTEGER NOT NULL REFERENCES observations(id),
  project TEXT NOT NULL, path TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('read','modified')),
  PRIMARY KEY (observation_id, project, path, kind)) WITHOUT ROWID;
CREATE INDEX observation_refs_project_path ON observation_refs(project, path);
CREATE TABLE project_links (project TEXT PRIMARY KEY, last_ms INTEGER NOT NULL);
`;

const SCHEMA_V5 = `
ALTER TABLE digests ADD COLUMN head TEXT;
ALTER TABLE consolidations ADD COLUMN head TEXT;
`;

const SCHEMA_V6 = `
CREATE TABLE observation_symbols (
  observation_id INTEGER NOT NULL, path TEXT NOT NULL, qualified_name TEXT NOT NULL,
  PRIMARY KEY (observation_id, path, qualified_name)) WITHOUT ROWID;
`;

// `DROP TABLE` runs an implicit DELETE under foreign keys; no table references `proposals`, so none fails.
const SCHEMA_V7 = `
CREATE TABLE proposals_new (
  id INTEGER PRIMARY KEY, digest_id INTEGER NOT NULL REFERENCES digests(id),
  kind TEXT NOT NULL CHECK (kind IN ('user_preference','project_convention','memory')),
  bullet TEXT NOT NULL, bullet_hash TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','accepted','rejected','expired')),
  attempts INTEGER NOT NULL DEFAULT 0, reason TEXT,
  created_at INTEGER NOT NULL, decided_at INTEGER);
INSERT INTO proposals_new (id, digest_id, kind, bullet, bullet_hash, state, attempts, reason, created_at, decided_at)
  SELECT id, digest_id, CASE kind WHEN 'preference' THEN 'project_convention' ELSE kind END,
    bullet, bullet_hash, state, attempts, reason, created_at, decided_at FROM proposals;
DROP TABLE proposals;
ALTER TABLE proposals_new RENAME TO proposals;
`;

/** What a step may ask of the world outside the store; `memory.ts` builds it from the registry and `user.json`. */
export type StepContext = {
  /** The id of the newest installed project named `name`, null when none has one. */
  idOf(name: string): string | null;
  /** The local user's id, null when `user.json` cannot be read or created. */
  userId: string | null;
};

type Step = string | ((db: sqlite.DatabaseSync, ctx: StepContext) => void);

/** Each id column and the name column it is filled from, with the rows that name a project. */
const ID_COLUMNS = [
  { table: "observation_refs", name: "project", id: "project_id", rows: "1" },
  { table: "project_links", name: "project", id: "project_id", rows: "1" },
  { table: "digests", name: "origin", id: "origin_id", rows: "origin IS NOT NULL" },
] as const;

/** Fills each null id column whose stored name `idOf` now answers; a name it cannot answer stays null. */
export function reresolveIds(db: sqlite.DatabaseSync, idOf: (name: string) => string | null): void {
  for (const { table, name, id, rows } of ID_COLUMNS) {
    const names = db
      .prepare(`SELECT DISTINCT ${name} AS name FROM ${table} WHERE ${id} IS NULL AND ${rows}`)
      .all() as { name: string }[];
    const fill = db.prepare(`UPDATE ${table} SET ${id} = ? WHERE ${name} = ? AND ${id} IS NULL`);
    for (const row of names) {
      const found = idOf(row.name);
      if (found !== null) fill.run(found, row.name);
    }
  }
}

function addIdColumns(db: sqlite.DatabaseSync, ctx: StepContext): void {
  db.exec(`
    ALTER TABLE observation_refs ADD COLUMN project_id TEXT;
    ALTER TABLE project_links ADD COLUMN project_id TEXT;
    ALTER TABLE digests ADD COLUMN origin_id TEXT;
    ALTER TABLE sessions ADD COLUMN user_id TEXT;
  `);
  reresolveIds(db, ctx.idOf);
  db.prepare("UPDATE sessions SET user_id = ?").run(ctx.userId);
}

/** STEPS[v] migrates a store at user_version v to v + 1. */
const STEPS: readonly Step[] = [
  SCHEMA_V1,
  SCHEMA_V2,
  SCHEMA_V3,
  addIdColumns,
  SCHEMA_V5,
  SCHEMA_V6,
  SCHEMA_V7,
  bulletTablesDdl(["project_convention", "memory"]),
];

export function userVersion(db: sqlite.DatabaseSync): number {
  return Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
}

/**
 * Applies the forward steps under a write lock. Returns the version it found when it
 * applied a step, null when another process had already migrated the store, and
 * "newer" when another process moved it past this version.
 */
export function migrate(db: sqlite.DatabaseSync, ctx: StepContext): number | null | "newer" {
  return transaction(db, () => {
    const v = userVersion(db);
    if (v >= SCHEMA_VERSION) return v > SCHEMA_VERSION ? "newer" : null;
    for (let step = v; step < SCHEMA_VERSION; step++) {
      const run = STEPS[step]!;
      if (typeof run === "string") db.exec(run);
      else run(db, ctx);
    }
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    return v;
  });
}
