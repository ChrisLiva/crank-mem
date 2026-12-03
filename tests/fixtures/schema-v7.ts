// The version-7 step copied from `git show 0bf33b2:src/hooks/lib/memory-schema.ts`
// (`SCHEMA_V7`): the frozen step that migration tests apply over `V1_DDL` to `V6_DDL`.
// Data only, so importing it registers no tests.

export const V7_DDL = `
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
