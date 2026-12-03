/** The SQL that creates the bullet tables, with `kinds` as the values the `kind` column accepts. */
export function bulletTablesDdl(kinds: readonly string[]): string {
  const list = kinds.map((kind) => `'${kind}'`).join(",");
  return `
CREATE TABLE bullets (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN (${list})),
  text TEXT NOT NULL,
  text_hash TEXT NOT NULL,
  checked_date TEXT NOT NULL,
  checked_sha TEXT,
  proposal_id INTEGER,
  created_at INTEGER NOT NULL,
  archived_at INTEGER,
  archived_reason TEXT,
  replaced_by INTEGER REFERENCES bullets(id),
  CHECK ((archived_at IS NULL) = (archived_reason IS NULL))
);
CREATE VIRTUAL TABLE bullets_fts USING fts5(text, content='bullets', content_rowid='id',
  tokenize='porter unicode61');
CREATE TRIGGER bullets_ai AFTER INSERT ON bullets BEGIN
  INSERT INTO bullets_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER bullets_ad AFTER DELETE ON bullets BEGIN
  INSERT INTO bullets_fts(bullets_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
CREATE TABLE bullet_vectors (bullet_id INTEGER PRIMARY KEY REFERENCES bullets(id),
  model TEXT NOT NULL, vector BLOB NOT NULL);
`;
}
