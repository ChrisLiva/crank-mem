// The version-4 step's ALTERs copied from `git show d04d641:src/hooks/lib/memory-schema.ts`
// (`addIdColumns`, minus the id fill the migration ran): the frozen step that migration tests
// apply over `V1_DDL`, `V2_DDL` and `V3_DDL`. Data only, so importing it registers no tests.

export const V4_DDL = `
ALTER TABLE observation_refs ADD COLUMN project_id TEXT;
ALTER TABLE project_links ADD COLUMN project_id TEXT;
ALTER TABLE digests ADD COLUMN origin_id TEXT;
ALTER TABLE sessions ADD COLUMN user_id TEXT;
`;
