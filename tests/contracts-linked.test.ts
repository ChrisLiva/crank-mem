import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { openCodeDb, refreshFileFacts } from "../src/hooks/lib/code-db.ts";
import { loadConfig } from "../src/hooks/lib/config.ts";
import { byCodeUnit } from "../src/hooks/lib/indexable.ts";
import { memoryPath } from "../src/hooks/lib/memory.ts";
import { projectName } from "../src/hooks/lib/owner.ts";
import {
  holdCodeDb,
  hookContext,
  plantMemory,
  runCli,
  runHook,
  seedMemory,
  type HookRun,
} from "./helpers.ts";
import { claudePostRead, claudePreEdit } from "./fixtures/payloads.ts";
import { usageLines } from "./fixtures/usage-lines.ts";
import { DND_QUERIES, tableProjects, type TableProjects } from "./fixtures/table-projects.ts";

const DND = "api/sql/dnd/queries.sql";
const MODELS = "dnd/spells/models.py";
/** Sessions whose `Spell` class in `MODELS` lands in the shown arm. */
const SHOWN = ["session-0", "session-1", "session-3"];

/** An `Edit` inside the dnd `Spell` class, in its own session so no seen mark carries over. */
function pushSpell(p: TableProjects, session: string): HookRun {
  const payload = claudePreEdit(
    p.provider,
    path.join(p.provider, MODELS),
    '__table__ = "spell"',
    "replaced",
    { sessionId: session, transcriptPath: `/u/.claude/projects/-p/${session}.jsonl` },
  );
  return runHook("src/hooks/pre-edit.ts", JSON.stringify(payload), p.provider, {
    CRANK_HOME: p.home,
  });
}

/** A `Read` of the consumer's dnd queries, in its own transcript so no seen mark carries over. */
function readQueries(p: TableProjects, stem: string): HookRun {
  const payload = claudePostRead(
    p.consumer,
    path.join(p.consumer, DND),
    `/u/.claude/projects/-c/${stem}.jsonl`,
  );
  return runHook("src/hooks/post-read.ts", JSON.stringify(payload), p.consumer, {
    CRANK_HOME: p.home,
  });
}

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

  test("callers waits at most the long wait on a linked consumer's busy code.db", () => {
    const p = tableProjects();
    p.scanAll();
    const env = { CRANK_HOME: p.home };
    const args = ["callers", "dnd/spells/models.py", "Spell"];

    const started = performance.now();
    const unheld = runCli(p.provider, args, env);
    const unheldMs = performance.now() - started;
    expect(unheld.status).toBe(0);
    expect(unheld.stdout).toContain("Consumers:");

    const release = holdCodeDb(p.consumer, { exclusive: true });
    try {
      const heldAt = performance.now();
      const held = runCli(p.provider, args, env);
      const heldMs = performance.now() - heldAt;
      expect(held.status).toBe(0);
      expect(heldMs - unheldMs).toBeLessThan(900);
    } finally {
      release();
    }
  });
});

describe("a table's contracts reach the push, the read and the search", () => {
  test("the provider's push lists the consumer by name, its read shows the provider's history, search finds it", () => {
    const p = tableProjects();
    p.scanAll();
    const env = { CRANK_HOME: p.home };
    const [observation] = seedMemory(p.provider, [
      { title: "Spell table keys", narrative: "Spell rows key on id.", filesRead: [MODELS] },
    ]);
    const list = lineStarting(DND_QUERIES, "-- name: ListSpells");

    const started = performance.now();
    const pushed = pushSpell(p, SHOWN[0]!);
    const unheld = performance.now() - started;
    expect(pushed.stderr).toBe("");
    expect(hookContext(pushed, "PreToolUse")).toContain(
      `Consumers:\n- ${p.consumerName}: ${DND}:${list} ListSpells\n`,
    );
    const push = usageLines(p.provider).findLast((l) => l.channel === "edit-push")!;
    expect(push.symbols).toMatchObject([{ name: "Spell", arm: "shown", files: [] }]);

    const release = holdCodeDb(p.consumer, { exclusive: true });
    try {
      const heldAt = performance.now();
      const held = pushSpell(p, SHOWN[1]!);
      const heldMs = performance.now() - heldAt;
      expect([held.status, held.stderr, held.stdout]).toEqual([0, "", ""]);
      expect(heldMs - unheld).toBeLessThan(800);
    } finally {
      release();
    }

    const read = readQueries(p, "551be959");
    expect([read.status, read.stderr]).toEqual([0, ""]);
    const context = hookContext(read);
    expect(context).toContain(
      `History of ${p.providerName}/${MODELS}, paired with ${DND}:\n` +
        `${p.providerName}#${observation} `,
    );
    expect(context).not.toContain(`History of ${DND}`);

    const again = readQueries(p, "551be959");
    expect([again.status, again.stderr, again.stdout]).toEqual([0, "", ""]);

    const found = runCli(p.consumer, ["search", DND], env).stdout.split("\n");
    expect(found.some((l) => l.startsWith(`${p.providerName}#${observation} `))).toBe(true);

    plantMemory(p.provider, "unreadable");
    const db = memoryPath(p.provider);
    fs.chmodSync(db, 0o000);
    try {
      const sealed = readQueries(p, "661be959");
      expect([sealed.status, sealed.stderr]).toEqual([0, ""]);
      expect(sealed.stdout).not.toContain("History of");
    } finally {
      fs.chmodSync(db, 0o644);
    }
  }, 60_000);

  test("the push lists the first three linked projects by name and no more", () => {
    const p = tableProjects(3);
    p.scanAll();
    const names = [p.consumer, ...p.extras].map(projectName).sort(byCodeUnit);
    const list = lineStarting(DND_QUERIES, "-- name: ListSpells");
    const text = hookContext(pushSpell(p, SHOWN[0]!), "PreToolUse");
    for (const name of names.slice(0, 3)) {
      expect(text).toContain(`- ${name}: ${DND}:${list} ListSpells`);
    }
    expect(text).not.toContain(names[3]!);
  }, 60_000);
});
