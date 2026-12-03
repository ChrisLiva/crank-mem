import * as crypto from "node:crypto";
import type * as sqlite from "node:sqlite";
import { applyBulletEdits, unlandedProposals, type SkippedEdit } from "./bullet-store.ts";
import { STAMPED_DATE } from "./bullets.ts";
import type { DigestInput, Memory, NewObservation, Position, SessionKey } from "./memory.ts";
import { one, position } from "./memory-read.ts";
import { transaction } from "./transaction.ts";
import { dailyUpkeep } from "./store-upkeep.ts";

// The store's writes, each taking the open `db` first; memory.ts → createMemory wires them.

/** A proposal still pending after this many counted runs expires. */
const MAX_ATTEMPTS = 3;

/** sha256 hex of the text, lowercased, with whitespace runs collapsed and trimmed. */
export function normalizedHash(text: string): string {
  return crypto
    .createHash("sha256")
    .update(text.toLowerCase().replace(/\s+/g, " ").trim())
    .digest("hex");
}

/** An observation's dedupe key: its normalized title and narrative. */
function contentHash(title: string, narrative: string): string {
  return normalizedHash(title + "\n" + narrative);
}

/** A proposal's dedupe key: its normalized bullet without dates, their `@sha` stamps or the `()` they leave empty. */
function bulletHash(bullet: string): string {
  return normalizedHash(bullet.replace(STAMPED_DATE, "").replace(/\(\s*\)/g, ""));
}

export function samePosition(a: Position | null, b: Position | null): boolean {
  return a === null || b === null ? a === b : a.uuid === b.uuid && a.timestamp === b.timestamp;
}

export function appendDigest(db: sqlite.DatabaseSync, input: DigestInput): "appended" | "stale" {
  const { session, next, summary } = input;
  const stale = Symbol();
  const result = transaction(db, () => {
    if (!samePosition(position(db, session.id), input.expected)) return stale;
    db.prepare(
      `INSERT INTO sessions (id, agent, transcript_path, position_uuid, position_ts, rejections, user_id)
         VALUES (?, ?, ?, ?, ?, 0, ?)
         ON CONFLICT(id) DO UPDATE SET agent = excluded.agent, transcript_path = excluded.transcript_path,
           position_uuid = excluded.position_uuid, position_ts = excluded.position_ts, rejections = 0,
           user_id = COALESCE(sessions.user_id, excluded.user_id)`,
    ).run(
      session.id,
      session.agent,
      session.transcriptPath,
      next.uuid,
      next.timestamp,
      input.userId,
    );
    const now = Date.now();
    const digestId = db
      .prepare(
        `INSERT INTO digests (session_id, created_at, model, cost_usd, request, investigated, learned, completed, next_steps, origin, origin_id, head)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        session.id,
        now,
        input.model,
        input.costUsd,
        summary.request,
        summary.investigated,
        summary.learned,
        summary.completed,
        summary.next_steps,
        input.origin,
        input.originId,
        input.head,
      ).lastInsertRowid;
    // ON CONFLICT names the unique column so a CHECK violation still throws; OR IGNORE would swallow it.
    const insertObservation = db.prepare(
      `INSERT INTO observations (digest_id, type, title, narrative, facts, content_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(content_hash) DO NOTHING`,
    );
    const insertFile = db.prepare(
      "INSERT OR IGNORE INTO observation_files (path, observation_id, kind) VALUES (?, ?, ?)",
    );
    const insertRef = db.prepare(
      "INSERT OR IGNORE INTO observation_refs (observation_id, project, project_id, path, kind) VALUES (?, ?, ?, ?, ?)",
    );
    const insertSymbol = db.prepare(
      "INSERT OR IGNORE INTO observation_symbols (observation_id, path, qualified_name) VALUES (?, ?, ?)",
    );
    for (const o of input.observations) {
      const inserted = insertObservation.run(
        digestId,
        o.type,
        o.title,
        o.narrative,
        JSON.stringify(o.facts),
        contentHash(o.title, o.narrative),
        now,
      );
      if (inserted.changes === 0) continue;
      for (const file of o.filesRead) insertFile.run(file, inserted.lastInsertRowid, "read");
      for (const file of o.filesModified)
        insertFile.run(file, inserted.lastInsertRowid, "modified");
      for (const r of o.refs)
        insertRef.run(inserted.lastInsertRowid, r.project, r.projectId, r.path, r.kind);
      o.symbols?.forEach((s) => insertSymbol.run(inserted.lastInsertRowid, s.path, s.qualified));
    }
    const insertProposal = db.prepare(
      `INSERT INTO proposals (digest_id, kind, bullet, bullet_hash, created_at)
         VALUES (?, ?, ?, ?, ?) ON CONFLICT(bullet_hash) DO NOTHING`,
    );
    for (const p of input.proposals)
      insertProposal.run(digestId, p.kind, p.bullet, bulletHash(p.bullet), now);
    // A row keeps its first flag.
    const flag = db.prepare(
      "UPDATE observations SET stale_at = ?, stale_reason = ?, stale_reviewed = 0 WHERE id = ? AND stale_at IS NULL",
    );
    for (const f of input.stale) flag.run(now, f.reason, f.id);
    upsertLinks(db, input.links, now);
    return "appended" as const;
  });
  return result === stale ? "stale" : result;
}

function upsertLinks(
  db: sqlite.DatabaseSync,
  links: { name: string; id: string | null }[],
  now: number,
): void {
  const link = db.prepare(
    `INSERT INTO project_links (project, project_id, last_ms) VALUES (?, ?, ?)
       ON CONFLICT(project) DO UPDATE SET last_ms = MAX(last_ms, excluded.last_ms),
         project_id = COALESCE(excluded.project_id, project_id)`,
  );
  for (const { name, id } of links) link.run(name, id, now);
}

export function addLinks(db: sqlite.DatabaseSync, links: { name: string; id: string }[]): void {
  upsertLinks(db, links, Date.now());
}

export function recordRejection(db: sqlite.DatabaseSync, session: SessionKey): number {
  const row = one(
    db,
    `INSERT INTO sessions (id, agent, transcript_path, rejections) VALUES (?, ?, ?, 1)
       ON CONFLICT(id) DO UPDATE SET rejections = rejections + 1 RETURNING rejections`,
    session.id,
    session.agent,
    session.transcriptPath,
  );
  return Number(row!.rejections);
}

export function putVectors(
  db: sqlite.DatabaseSync,
  model: string,
  rows: Parameters<Memory["putVectors"]>[1],
): void {
  transaction(db, () => {
    const put = db.prepare(
      "INSERT OR REPLACE INTO observation_vectors (observation_id, model, vector) VALUES (?, ?, ?)",
    );
    for (const { id, vector } of rows) {
      put.run(id, model, new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength));
    }
  });
}

/**
 * An ok run's writes: its bullet edits, then its proposal decisions, and its stale verdicts. An accepted
 * decision is held back when its proposal is in `run.unlanded` or its edit here was skipped and did not
 * land (a skip because a live bullet already holds the text counts as landed).
 */
function applyOkRun(
  db: sqlite.DatabaseSync,
  run: Extract<Parameters<Memory["recordConsolidation"]>[0], { outcome: "ok" }>,
  now: number,
): SkippedEdit[] {
  const skipped = applyBulletEdits(db, run.edits, {
    today: run.today,
    head: run.head ?? null,
    due: run.due,
    kinds: ["project_convention", "memory"],
    storeProposal: true,
  });
  const unlanded = new Set([...(run.unlanded ?? []), ...unlandedProposals(skipped)]);
  const decide = db.prepare(
    "UPDATE proposals SET state = ?, reason = ?, decided_at = ? WHERE id = ? AND state = 'pending'",
  );
  for (const d of run.decided) {
    if (d.state !== "accepted" || !unlanded.has(d.id)) decide.run(d.state, d.reason, now, d.id);
  }
  const confirm = db.prepare(
    "UPDATE observations SET stale_reviewed = 1 WHERE id = ? AND stale_at IS NOT NULL",
  );
  const clear = db.prepare(
    "UPDATE observations SET stale_at = NULL, stale_reason = NULL, stale_reviewed = 0 WHERE id = ?",
  );
  for (const v of run.verdicts) (v.verdict === "confirmed" ? confirm : clear).run(v.id);
  return skipped;
}

export function recordConsolidation(
  db: sqlite.DatabaseSync,
  run: Parameters<Memory["recordConsolidation"]>[0],
): SkippedEdit[] {
  return transaction(db, () => {
    const now = Date.now();
    db.prepare(
      "INSERT INTO consolidations (started_at, finished_at, outcome, model, cost_usd, head) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(run.startedMs, now, run.outcome, run.model, run.costUsd, run.head ?? null);
    if (run.outcome === "conflict") return [];
    const attempt = db.prepare(
      "UPDATE proposals SET attempts = attempts + 1 WHERE id = ? AND state = 'pending'",
    );
    for (const id of run.sent) attempt.run(id);
    const skipped = run.outcome === "ok" ? applyOkRun(db, run, now) : [];
    const expire = db.prepare(
      "UPDATE proposals SET state = 'expired', decided_at = ? WHERE id = ? AND state = 'pending' AND attempts >= ?",
    );
    for (const id of run.sent) expire.run(now, id, MAX_ATTEMPTS);
    return skipped;
  });
}

export function maintain(
  db: sqlite.DatabaseSync,
  file: string,
  nowMs = Date.now(),
): ReturnType<Memory["maintain"]> {
  return dailyUpkeep(db, file, nowMs, (cutoff) =>
    transaction(db, () => {
      const expired = "SELECT id FROM observations WHERE stale_at IS NOT NULL AND stale_at < ?";
      db.prepare(`DELETE FROM observation_files WHERE observation_id IN (${expired})`).run(cutoff);
      db.prepare(`DELETE FROM observation_refs WHERE observation_id IN (${expired})`).run(cutoff);
      db.prepare(`DELETE FROM observation_symbols WHERE observation_id IN (${expired})`).run(
        cutoff,
      );
      db.prepare(`DELETE FROM observation_vectors WHERE observation_id IN (${expired})`).run(
        cutoff,
      );
      return Number(
        db
          .prepare("DELETE FROM observations WHERE stale_at IS NOT NULL AND stale_at < ?")
          .run(cutoff).changes,
      );
    }),
  );
}
