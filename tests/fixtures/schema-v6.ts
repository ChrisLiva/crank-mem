// The version-6 step copied from `git show 36a9076:src/hooks/lib/memory-schema.ts`
// (`SCHEMA_V6`): the frozen step that migration tests apply over `V1_DDL` to `V5_DDL`.
// Data only, so importing it registers no tests.

export const V6_DDL = `
CREATE TABLE observation_symbols (
  observation_id INTEGER NOT NULL, project_id TEXT, path TEXT NOT NULL, qualified_name TEXT NOT NULL,
  PRIMARY KEY (observation_id, path, qualified_name)) WITHOUT ROWID;
`;
