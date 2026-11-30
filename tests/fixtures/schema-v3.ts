// SCHEMA_V3 copied verbatim from `git show 3f7e3e9:src/hooks/lib/memory-schema.ts`: the
// frozen version-3 step that migration tests apply over `V1_DDL` and `V2_DDL`. Data only,
// so importing it registers no tests.

export const V3_DDL = `
ALTER TABLE digests ADD COLUMN origin TEXT;
CREATE TABLE observation_refs (
  observation_id INTEGER NOT NULL REFERENCES observations(id),
  project TEXT NOT NULL, path TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('read','modified')),
  PRIMARY KEY (observation_id, project, path, kind)) WITHOUT ROWID;
CREATE INDEX observation_refs_project_path ON observation_refs(project, path);
CREATE TABLE project_links (project TEXT PRIMARY KEY, last_ms INTEGER NOT NULL);
`;
