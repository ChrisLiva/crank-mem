// The version-5 step's ALTERs copied from `git show 80e5e49:src/hooks/lib/memory-schema.ts`
// (`SCHEMA_V5`): the frozen step that migration tests apply over `V1_DDL` to `V4_DDL`.
// Data only, so importing it registers no tests.

export const V5_DDL = `
ALTER TABLE digests ADD COLUMN head TEXT;
ALTER TABLE consolidations ADD COLUMN head TEXT;
`;
