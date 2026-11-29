import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { openCodeDb, refreshFileFacts } from "../src/hooks/lib/code-db.ts";
import { loadConfig } from "../src/hooks/lib/config.ts";
import { runCli } from "./helpers.ts";
import { DND_QUERIES, tableProjects } from "./fixtures/table-projects.ts";

/** The 1-based line of the first line of `text` that starts with `prefix`. */
function lineStarting(text: string, prefix: string): number {
  const at = text.split("\n").findIndex((l) => l.startsWith(prefix));
  expect(at).toBeGreaterThanOrEqual(0);
  return at + 1;
}

describe("a table's model lists the queries in a linked project that read it", () => {
  test("callers and impact pair by directory name, read the linked store as it stands and report its pending files", () => {
    const p = tableProjects();
    p.scanAll();
    const env = { CRANK_HOME: p.home };
    const dnd = "api/sql/dnd/queries.sql";
    const list = lineStarting(DND_QUERIES, "-- name: ListSpells");
    const get = lineStarting(DND_QUERIES, "-- name: GetSpell");
    const block =
      `Consumers:\n${p.consumerName}: ${dnd}:${list} ListSpells\n` +
      `${p.consumerName}: ${dnd}:${get} GetSpell\n`;
    const consumerDb = path.join(p.consumer, ".crank/code.db");
    const mtime = fs.statSync(consumerDb).mtimeMs;

    const callers = runCli(p.provider, ["callers", "dnd/spells/models.py", "Spell"], env);
    expect(callers.status).toBe(0);
    expect(callers.stdout).toContain(block);
    expect(callers.stdout).not.toContain("nimble");
    expect(callers.stdout).not.toContain("queries.sql:1 Other");
    expect(callers.stdout).not.toContain("runs");
    expect(callers.stdout.match(/queries\.sql/g)).toHaveLength(2);
    expect(fs.statSync(consumerDb).mtimeMs).toBe(mtime);

    const impact = runCli(p.provider, ["impact", "dnd/spells/models.py"], env);
    expect(impact.status).toBe(0);
    expect(impact.stdout).toContain(block);

    const classes = runCli(
      p.provider,
      ["callers", "aime/features/models.py", "CharacterClass"],
      env,
    );
    expect(classes.status).toBe(0);
    expect(classes.stdout).not.toContain("Consumers:");

    const files = ["code.db", "code.db-wal", "code.db-shm"]
      .map((name) => path.join(p.consumer, ".crank", name))
      .filter((file) => fs.existsSync(file));
    try {
      for (const file of files) fs.chmodSync(file, 0o000);
      const sealed = runCli(p.provider, ["callers", "dnd/spells/models.py", "Spell"], env);
      expect(sealed.status).toBe(0);
      expect(sealed.stdout).not.toContain("Consumers:");
    } finally {
      for (const file of files) fs.chmodSync(file, 0o644);
    }

    // The file's facts are recorded without a parse, as a hook does, so it is pending.
    fs.writeFileSync(
      path.join(p.consumer, "api/sql/dnd/extra.sql"),
      "-- name: X :one\nSELECT 1;\n",
    );
    const opened = openCodeDb(p.consumer, "write");
    refreshFileFacts(p.consumer, loadConfig(path.join(p.consumer, ".crank")), opened.db!, Infinity);
    opened.db!.close();
    const pending = runCli(p.provider, ["callers", "dnd/spells/models.py", "Spell"], env);
    expect(pending.status).toBe(0);
    expect(pending.stdout).toContain(block);
    expect(pending.stdout.endsWith(`(${p.consumerName}: 1 file(s) still pending parse)\n`)).toBe(
      true,
    );
  });
});
