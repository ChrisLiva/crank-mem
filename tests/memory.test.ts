import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type * as sqlite from "node:sqlite";
import {
  MEMORY_FILE,
  memoryPath,
  openMemory,
  openStoreForWrite,
  readStore,
  readStoreSync,
  storeStatus,
  storeVersion,
  type DigestInput,
  type Memory,
  type MemoryReader,
  type NewObservation,
  type Position,
  type SearchQuery,
} from "../src/hooks/lib/memory.ts";
import { openCodeDb } from "../src/hooks/lib/code-db.ts";
import { SCHEMA_VERSION } from "../src/hooks/lib/memory-schema.ts";
import type { StoreStatus } from "../src/hooks/lib/wire.ts";
import { V1_DDL } from "./fixtures/schema-v1.ts";
import { closeWritables, openWritable, plantCodeDb, plantMemory, seedMemory } from "./helpers.ts";
import { workspace } from "./workspace.ts";

afterEach(closeWritables);

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "crank-memory-"));
}

function tmpFile(): string {
  return memoryPath(tmpRoot());
}

const writable = (file = tmpFile()): Memory => openWritable(file);

function obs(over: Partial<NewObservation> & { title: string; narrative: string }): NewObservation {
  return { type: "discovery", facts: [], filesRead: [], filesModified: [], refs: [], ...over };
}

function digest(
  sessionId: string,
  expected: Position | null,
  next: Position,
  over: Partial<DigestInput> = {},
): DigestInput {
  return {
    session: { id: sessionId, agent: "claude", transcriptPath: `/t/${sessionId}.jsonl` },
    expected,
    next,
    model: "haiku",
    costUsd: 0.01,
    summary: { request: "r", investigated: "i", learned: "l", completed: "c", next_steps: "n" },
    observations: [],
    proposals: [],
    stale: [],
    origin: null,
    originId: null,
    head: null,
    links: [],
    userId: null,
    ...over,
  };
}

const P1 = { uuid: "u-1", timestamp: "2026-11-02T10:00:00.123Z" };
const P2 = { uuid: "u-2", timestamp: "2026-11-02T10:05:00.456Z" };

const summary = (next_steps: string) => ({
  request: "r",
  investigated: "i",
  learned: "l",
  completed: "c",
  next_steps,
});

/** A store built from the frozen version-1 schema, at user_version 1. */
function v1Root(): string {
  const root = tmpRoot();
  const file = memoryPath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const raw = new (process.getBuiltinModule("node:sqlite").DatabaseSync)(file);
  raw.exec(V1_DDL);
  raw.exec("PRAGMA user_version = 1");
  raw.close();
  return root;
}

describe("openMemory", () => {
  test("a writer reports the version it migrated from, and snapshots a migrated store but not a new one", () => {
    const SNAPSHOT_NAME = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-v1\.db$/;
    const fresh = tmpFile();
    const created = openMemory(fresh, "write");
    expect(created.status === "open" && created.migratedFrom).toBe(0);
    if (created.status === "open") created.memory.close();
    expect(fs.existsSync(path.join(path.dirname(fresh), "backups/memory"))).toBe(false);
    const reopened = openMemory(fresh, "write");
    expect(reopened.status === "open" && reopened.migratedFrom).toBeNull();
    if (reopened.status === "open") reopened.memory.close();

    const file = memoryPath(v1Root());
    const migrated = openMemory(file, "write");
    expect(migrated.status === "open" && migrated.migratedFrom).toBe(1);
    if (migrated.status === "open") migrated.memory.close();
    const dir = path.join(path.dirname(file), "backups/memory");
    const names = fs.readdirSync(dir);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(SNAPSHOT_NAME);
    expect(openMemory(path.join(dir, names[0]!), "read").status).toBe("older");
    expect(fs.readdirSync(dir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  test("a runtime without node:sqlite is unreadable", () => {
    const file = tmpFile();
    writable(file);
    const original = process.getBuiltinModule;
    process.getBuiltinModule = () => undefined;
    try {
      expect(openMemory(file, "write").status).toBe("unreadable");
      expect(openMemory(file, "read").status).toBe("unreadable");
    } finally {
      process.getBuiltinModule = original;
    }
  });
});

describe("store by root", () => {
  /** A root whose store holds the one observation `Root fact`. */
  function openRoot(): string {
    const root = tmpRoot();
    const w = openStoreForWrite(root);
    if (w.status !== "open") throw new Error(`expected open, got ${w.status}`);
    try {
      w.memory.appendDigest(
        digest(
          "root",
          null,
          { uuid: "u1", timestamp: "2026-01-01T00:00:00.000Z" },
          { observations: [obs({ title: "Root fact", narrative: "n" })] },
        ),
      );
    } finally {
      w.memory.close();
    }
    return root;
  }

  const emptyRoot = () => tmpRoot();

  function plantedRoot(state: "newer" | "unreadable" | "broken"): string {
    const root = emptyRoot();
    plantMemory(root, state);
    return root;
  }

  test("read journey", async () => {
    const root = openRoot();
    const zeroByte = emptyRoot();
    fs.mkdirSync(path.join(zeroByte, ".crank"));
    fs.writeFileSync(path.join(zeroByte, ".crank", MEMORY_FILE), "");
    const rows: [string, StoreStatus][] = [
      [root, "open"],
      [emptyRoot(), "missing"],
      [zeroByte, "missing"],
      [plantedRoot("unreadable"), "unreadable"],
      [plantedRoot("newer"), "newer"],
      [v1Root(), "older"],
    ];
    const statusesOf = async (r: string) => {
      let calls = 0;
      const fn = () => {
        calls++;
        return null;
      };
      return {
        sync: readStoreSync(r, fn).status,
        async: (await readStore(r, fn)).status,
        status: storeStatus(r),
        calls,
      };
    };
    for (const [r, status] of rows) {
      expect(await statusesOf(r)).toEqual({
        sync: status,
        async: status,
        status,
        calls: status === "open" ? 2 : 0,
      });
    }
    const broken = plantedRoot("broken");
    expect(readStoreSync(broken, (m) => m.recent(1))).toEqual({ status: "unreadable" });
    expect(await readStore(broken, (m) => m.recent(1))).toEqual({ status: "unreadable" });
    expect(storeStatus(broken)).toBe("unreadable");
    const bug = () => {
      throw new Error("bug in fn");
    };
    expect(() => readStoreSync(root, bug)).toThrow("bug in fn");
    await expect(readStore(root, bug)).rejects.toThrow("bug in fn");

    const original = process.getBuiltinModule;
    process.getBuiltinModule = () => undefined;
    try {
      expect(await statusesOf(root)).toEqual({
        sync: "unreadable",
        async: "unreadable",
        status: "unreadable",
        calls: 0,
      });
    } finally {
      process.getBuiltinModule = original;
    }

    const store = path.join(root, ".crank", MEMORY_FILE);
    const noSidecars = () =>
      expect([fs.existsSync(`${store}-wal`), fs.existsSync(`${store}-shm`)]).toEqual([
        false,
        false,
      ]);
    const titles = (m: MemoryReader) => m.recent(5).map((l) => l.title);
    expect(readStoreSync(root, titles)).toEqual({ status: "open", value: ["Root fact"] });
    noSidecars();
    expect(await readStore(root, async (m) => titles(m))).toEqual({
      status: "open",
      value: ["Root fact"],
    });
    noSidecars();
    storeStatus(root);
    noSidecars();

    // An installed project before its first digest has .crank/ and no store.
    const missing = emptyRoot();
    const installed = emptyRoot();
    fs.mkdirSync(path.join(installed, ".crank"));
    for (const r of [missing, installed]) {
      readStoreSync(r, () => null);
      await readStore(r, () => null);
      storeStatus(r);
      expect(storeVersion(r)).toBeNull();
    }
    expect(fs.existsSync(path.join(missing, ".crank"))).toBe(false);
    expect(fs.readdirSync(path.join(installed, ".crank"))).toEqual([]);

    // storeVersion reads any version, even from a WAL store closed with no -shm.
    const newer = plantedRoot("newer");
    expect(fs.existsSync(path.join(newer, ".crank", `${MEMORY_FILE}-shm`))).toBe(false);
    expect(storeVersion(newer)).toBe(SCHEMA_VERSION + 1);
    expect(storeVersion(plantedRoot("unreadable"))).toBeNull();
    expect(storeVersion(root)).toBe(SCHEMA_VERSION);

    const boom = new Error("boom");
    const saved: MemoryReader[] = [];
    const throwing = (m: MemoryReader): null => {
      saved.push(m);
      throw boom;
    };
    let thrown: unknown;
    try {
      readStoreSync(root, throwing);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBe(boom);
    await expect(readStore(root, throwing)).rejects.toBe(boom);
    expect(saved).toHaveLength(2);
    for (const m of saved) expect(() => m.recent(1)).toThrow("database is not open");
    noSidecars();

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = readStore(root, async (m) => {
      await gate;
      return m.recent(5).length;
    });
    expect(await readStore(root, (m) => m.recent(5).length)).toEqual({ status: "open", value: 1 });
    release();
    expect(await first).toEqual({ status: "open", value: 1 });
  });

  test("worktree mapping", async () => {
    const ws = workspace();
    seedMemory(ws.payments, [{ title: "Payments fact" }]);
    const titles = (m: MemoryReader) => m.recent(5).map((l) => l.title);
    expect(readStoreSync(ws.worktree, titles)).toEqual({
      status: "open",
      value: ["Payments fact"],
    });
    expect(await readStore(ws.worktree, titles)).toEqual({
      status: "open",
      value: ["Payments fact"],
    });
    const w = openStoreForWrite(ws.worktree);
    expect(w.status === "open" && w.migratedFrom).toBeNull();
    if (w.status === "open") w.memory.close();
    expect(storeStatus(ws.worktree)).toBe("open");
    expect(storeVersion(ws.worktree)).toBe(SCHEMA_VERSION);
    expect(fs.existsSync(path.join(ws.worktree, ".crank"))).toBe(false);
  });

  test("readStoreSync refuses an async reader at compile time", () => {
    if (Date.now() < 0) {
      // @ts-expect-error an async reader would outlive the store
      readStoreSync("", async (m) => m.recent(1));
    }
  });
});

describe("a store opened by root follows renames", () => {
  /** A project whose `code.db` records each `[old, new]` rename. */
  function renamedRoot(renames: [string, string][]): string {
    const root = tmpRoot();
    fs.mkdirSync(path.join(root, ".crank"));
    const opened = openCodeDb(root, "write");
    const insert = opened.db!.prepare(
      "INSERT INTO renames (commit_sha, old_path, new_path) VALUES (?, ?, ?)",
    );
    for (const [from, to] of renames) insert.run("a".repeat(40), from, to);
    opened.db!.close();
    return root;
  }

  /** One row per path, titled `chain <path>` and citing the path, plus another project's file cited by each. */
  function seedPaths(root: string, paths: string[]): Map<string, number> {
    const found = seedMemory(
      root,
      paths.map((p) => ({
        title: `chain ${p}`,
        filesRead: [p],
        refs: [{ project: "other", path: `lib/${p}`, kind: "read" as const }],
      })),
    );
    return new Map(paths.map((p, i) => [p, found[i]!]));
  }

  type Answers = { history: number[]; list: number[]; search: number[]; paired: string[] };

  const answers = (m: MemoryReader, given: string[]): Answers => ({
    history: m.fileHistory(given, 10).map((l) => l.id),
    list: m
      .list({ limit: 10, type: null, files: given, stale: false, before: null })
      .map((l) => l.id),
    search: m
      .search({
        text: "chain",
        vector: null,
        limit: 10,
        type: null,
        sinceMs: null,
        files: given,
        stale: false,
        related: { seeds: [], neighbours: [] },
      })
      .map((h) => h.line.id),
    paired: m.pairedPaths(given, 10).map((p) => p.path),
  });

  /** `answers` for `given` through each of the three root-keyed opens. */
  async function throughEveryOpen(root: string, given: string[]): Promise<Answers[]> {
    const sync = readStoreSync(root, (m) => answers(m, given));
    const async = await readStore(root, (m) => answers(m, given));
    const writer = openStoreForWrite(root);
    if (sync.status !== "open" || async.status !== "open" || writer.status !== "open")
      throw new Error("a store did not open");
    try {
      return [sync.value, async.value, answers(writer.memory, given)];
    } finally {
      writer.memory.close();
    }
  }

  const sorted = (ids: number[]) => [...ids].sort((x, y) => x - y);

  test("a name of a renamed file reaches the rows stored under every name, chains and a rename back included", async () => {
    const chain = renamedRoot([
      ["src/a.ts", "src/b.ts"],
      ["src/b.ts", "src/c.ts"],
    ]);
    const chainIds = seedPaths(chain, ["src/a.ts", "src/b.ts", "src/c.ts"]);
    const back = renamedRoot([
      ["src/a.ts", "src/b.ts"],
      ["src/b.ts", "src/a.ts"],
    ]);
    const backIds = seedPaths(back, ["src/a.ts", "src/b.ts"]);
    for (const [root, ids] of [
      [chain, chainIds],
      [back, backIds],
    ] as const) {
      for (const name of ids.keys()) {
        for (const got of await throughEveryOpen(root, [name])) {
          const all = sorted([...ids.values()]);
          expect(sorted(got.history)).toEqual(all);
          expect(sorted(got.list)).toEqual(all);
          expect(sorted(got.search)).toEqual(all);
          expect([...got.paired].sort()).toEqual([...ids.keys()].map((p) => `lib/${p}`).sort());
        }
      }
    }
  });

  test("a file with no rename answers for its own rows only", async () => {
    const root = renamedRoot([["src/a.ts", "src/b.ts"]]);
    const ids = seedPaths(root, ["src/a.ts", "src/b.ts", "src/other.ts"]);
    for (const got of await throughEveryOpen(root, ["src/other.ts"]))
      expect(got.history).toEqual([ids.get("src/other.ts")!]);
  });

  test("a renamed file counts once in the graph list: its weight splits over its names' rows, and other seeds keep theirs", () => {
    const root = renamedRoot([["src/a_old.ts", "src/a.ts"]]);
    const [x, y, y2] = seedMemory(root, [
      { title: "other seed row", filesRead: ["src/b.ts"] },
      { title: "old name row", filesRead: ["src/a_old.ts"] },
      { title: "new name row", filesRead: ["src/a.ts"] },
    ]) as [number, number, number];
    const found = readStoreSync(root, (m) =>
      m
        .search({
          text: "nomatch",
          vector: null,
          limit: 10,
          type: null,
          sinceMs: null,
          files: null,
          stale: false,
          related: { seeds: ["src/a.ts", "src/b.ts"], neighbours: [] },
        })
        .map((h) => h.line.id),
    );
    expect(found).toEqual({ status: "open", value: [x, y2, y] });
  });

  test("namesOf lists the given paths, then every other name of their files in code-unit order", async () => {
    const root = renamedRoot([
      ["src/a.ts", "src/b.ts"],
      ["src/b.ts", "src/c.ts"],
      ["lib/z.ts", "lib/y.ts"],
    ]);
    seedMemory(root, [{ title: "any" }]);
    const names = (given: string[]) => readStoreSync(root, (m) => m.namesOf(given));
    expect(names(["src/b.ts"])).toEqual({
      status: "open",
      value: ["src/b.ts", "src/a.ts", "src/c.ts"],
    });
    expect(names(["src/c.ts", "src/a.ts", "src/c.ts"])).toEqual({
      status: "open",
      value: ["src/c.ts", "src/a.ts", "src/b.ts"],
    });
    expect(names(["src/b.ts", "lib/z.ts"])).toEqual({
      status: "open",
      value: ["src/b.ts", "lib/z.ts", "lib/y.ts", "src/a.ts", "src/c.ts"],
    });
    expect(names(["src/none.ts"])).toEqual({ status: "open", value: ["src/none.ts"] });
    expect(await readStore(root, (m) => m.namesOf([]))).toEqual({ status: "open", value: [] });
  });

  test("a code.db that is missing or at another version leaves paths as written, and the store open", async () => {
    const missing = tmpRoot();
    const newer = tmpRoot();
    plantCodeDb(newer, "newer");
    for (const root of [missing, newer]) {
      const ids = seedPaths(root, ["src/a.ts", "src/b.ts"]);
      for (const got of await throughEveryOpen(root, ["src/a.ts"])) {
        expect(got.history).toEqual([ids.get("src/a.ts")!]);
        expect(got.list).toEqual([ids.get("src/a.ts")!]);
        expect(got.search).toEqual([ids.get("src/a.ts")!]);
        expect(got.paired).toEqual(["lib/src/a.ts"]);
      }
      const graphList = readStoreSync(root, (m) =>
        m
          .search({
            text: "",
            vector: null,
            limit: 10,
            type: null,
            sinceMs: null,
            files: null,
            stale: false,
            related: { seeds: ["src/a.ts"], neighbours: [] },
          })
          .map((h) => h.line.id),
      );
      expect(graphList).toEqual({ status: "open", value: [ids.get("src/a.ts")!] });
      expect(readStoreSync(root, (m) => m.namesOf(["src/a.ts"]))).toEqual({
        status: "open",
        value: ["src/a.ts"],
      });
      expect(storeStatus(root)).toBe("open");
    }
  });

  test("a handle from openMemory on a bare file matches paths exactly", () => {
    const root = renamedRoot([["src/a.ts", "src/b.ts"]]);
    const ids = seedPaths(root, ["src/a.ts", "src/b.ts"]);
    const opened = openMemory(memoryPath(root), "read");
    if (opened.status !== "open") throw new Error(`expected open, got ${opened.status}`);
    try {
      const got = answers(opened.memory, ["src/b.ts"]);
      expect(got.history).toEqual([ids.get("src/b.ts")!]);
      expect(got.search).toEqual([ids.get("src/b.ts")!]);
      expect(opened.memory.namesOf(["src/b.ts", "src/b.ts"])).toEqual(["src/b.ts"]);
    } finally {
      opened.memory.close();
    }
  });
});

describe("appendDigest", () => {
  test("a stored digest reads back with the literal values it went in with", () => {
    const file = tmpFile();
    const memory = writable(file);
    const before = Date.now();
    const input = obs({
      type: "decision",
      title: 'Lock → retry ünïcode "quoted"',
      narrative: "Line one\nline two 🙂",
      facts: ["fact, with comma", "[bracket]", ""],
      filesRead: ["src/ä b.ts"],
      filesModified: ["src/c.ts"],
    });
    expect(memory.appendDigest(digest("stem-1", null, P1, { observations: [input] }))).toBe(
      "appended",
    );
    const [line] = memory.recent(50);
    expect(line).toBeDefined();
    expect(line!.type).toBe("decision");
    expect(line!.title).toBe(input.title);
    expect(line!.createdAtMs).toBeGreaterThanOrEqual(before);
    expect(memory.get([line!.id])).toEqual([
      {
        ...line!,
        sessionId: "stem-1",
        userId: null,
        narrative: input.narrative,
        facts: input.facts,
        filesRead: input.filesRead,
        filesModified: input.filesModified,
        symbols: [],
        staleFlag: null,
      },
    ]);
    expect(memory.fileHistory(["src/ä b.ts"], 5)).toEqual([line!]);
    memory.appendDigest(
      digest("stem-1", P1, P2, {
        observations: [
          obs({
            title: "dup paths",
            narrative: "n",
            filesRead: ["src/a.ts", "src/a.ts"],
            filesModified: ["src/a.ts"],
          }),
        ],
      }),
    );
    const [dup] = memory.get([memory.recent(1)[0]!.id]);
    expect(dup!.filesRead).toEqual(["src/a.ts"]);
    expect(dup!.filesModified).toEqual(["src/a.ts"]);
    closeWritables();
    const r = openMemory(file, "read");
    if (r.status !== "open") throw new Error(r.status);
    expect(r.memory.get([line!.id])[0]!.facts).toEqual(input.facts);
    r.memory.close();
  });

  test("checks the expected position and writes nothing when stale", () => {
    const memory = writable();
    expect(memory.position("s")).toBeNull();
    expect(
      memory.appendDigest(
        digest("s", null, P1, { observations: [obs({ title: "a", narrative: "b" })] }),
      ),
    ).toBe("appended");
    expect(memory.position("s")).toEqual(P1);
    const before = memory.recent(50);
    expect(
      memory.appendDigest(
        digest("s", null, P2, { observations: [obs({ title: "c", narrative: "d" })] }),
      ),
    ).toBe("stale");
    expect(memory.recent(50)).toEqual(before);
    expect(memory.position("s")).toEqual(P1);
    expect(memory.appendDigest(digest("s", { uuid: "u-1", timestamp: "other" }, P2))).toBe("stale");
    const x = memory.recent(1)[0]!.id;
    expect(
      memory.appendDigest(
        digest("s", { uuid: "u-1", timestamp: "other" }, P2, {
          proposals: [{ kind: "memory", bullet: "- **Lock**: retry 2 s" }],
          stale: [{ id: x, reason: "gone" }],
        }),
      ),
    ).toBe("stale");
    expect(memory.stats("m", 0).pendingProposals).toBe(0);
    expect(memory.get([x])[0]!.staleFlag).toBeNull();
    expect(memory.appendDigest(digest("s", P1, P2))).toBe("appended");
    expect(memory.position("s")).toEqual(P2);
  });

  test("a throw mid-digest rolls back every row", () => {
    const memory = writable();
    memory.appendDigest(
      digest("s", null, P1, { observations: [obs({ title: "a", narrative: "b" })] }),
    );
    const before = memory.recent(50);
    const bad = {
      ...obs({ title: "x", narrative: "y" }),
      type: "nope",
    } as unknown as NewObservation;
    expect(() =>
      memory.appendDigest(
        digest("s", P1, P2, { observations: [obs({ title: "ok", narrative: "fine" }), bad] }),
      ),
    ).toThrow();
    expect(memory.recent(50)).toEqual(before);
    expect(memory.position("s")).toEqual(P1);
    expect(memory.appendDigest(digest("s", P1, P2))).toBe("appended");
  });

  test("an observation with the same normalized title and narrative adds no row", () => {
    const memory = writable();
    memory.appendDigest(
      digest("s", null, P1, {
        observations: [
          obs({ title: "Lock  Retry", narrative: "A", filesRead: ["src/a.ts"] }),
          obs({ title: "lock retry", narrative: "a", filesRead: ["src/dup.ts"] }),
          obs({ title: "Other", narrative: "B" }),
        ],
      }),
    );
    expect(memory.recent(50).length).toBe(2);
    expect(memory.fileHistory(["src/dup.ts"], 5)).toEqual([]);
    expect(
      memory.appendDigest(
        digest("s", P1, P2, { observations: [obs({ title: " LOCK retry ", narrative: "a " })] }),
      ),
    ).toBe("appended");
    expect(memory.recent(50).length).toBe(2);
  });
});

describe("refs and links", () => {
  test("refs pair a file with other projects' files, newest first", () => {
    const memory = writable();
    expect(memory.links()).toEqual([]);
    memory.appendDigest(
      digest("s", null, P1, {
        links: [{ name: "analytics", id: "an-1" }],
        observations: [
          obs({
            title: "Pay call",
            narrative: "a calls pay",
            filesRead: ["src/a.ts"],
            refs: [
              { project: "payments-api", projectId: "pay-1", path: "src/pay.ts", kind: "read" },
            ],
          }),
        ],
      }),
    );
    Bun.sleepSync(2);
    memory.appendDigest(
      digest("s", P1, P2, {
        observations: [
          obs({
            title: "Store call",
            narrative: "a calls b",
            filesModified: ["src/a.ts"],
            refs: [{ project: "storefront", projectId: null, path: "src/b.ts", kind: "modified" }],
          }),
          obs({
            title: "pay call",
            narrative: "A calls pay",
            filesRead: ["src/a.ts"],
            refs: [{ project: "zzz-dup", projectId: null, path: "src/dup.ts", kind: "read" }],
          }),
        ],
      }),
    );
    const paired = [
      { project: "storefront", projectId: null, path: "src/b.ts" },
      { project: "payments-api", projectId: "pay-1", path: "src/pay.ts" },
    ];
    expect(memory.pairedPaths(["src/a.ts"], 3)).toEqual(paired);
    expect(memory.pairedPaths(["src/a.ts"], 1)).toEqual([paired[0]!]);
    expect(memory.pairedPaths(["src/none.ts"], 3)).toEqual([]);
    expect(memory.links()).toEqual([
      { name: "analytics", id: "an-1" },
      { name: "payments-api", id: "pay-1" },
      { name: "storefront", id: null },
    ]);
  });

  test("share rows are never the latest summary", () => {
    const memory = writable();
    expect(
      memory.appendDigest(digest("s", null, P1, { origin: null, summary: summary("Ship it") })),
    ).toBe("appended");
    expect(
      memory.appendDigest(
        digest("s", P1, P2, { origin: "H", costUsd: 0, summary: summary("Share row") }),
      ),
    ).toBe("appended");
    expect(memory.latestNextSteps()).toBe("Ship it");
    expect(memory.latestSummary("s")!.next_steps).toBe("Ship it");
    expect(
      memory
        .activity(0)
        .digests.map((d) => d.costUsd)
        .sort(),
    ).toEqual([0, 0.01]);
  });

  test("the daily pass deletes an expired observation's refs", () => {
    const DAY_MS = 24 * 3_600_000;
    const memory = writable();
    memory.appendDigest(
      digest("s", null, P1, {
        observations: [
          obs({
            title: "Pay call",
            narrative: "a calls pay",
            filesRead: ["src/a.ts"],
            refs: [{ project: "payments-api", projectId: null, path: "src/pay.ts", kind: "read" }],
          }),
        ],
      }),
    );
    const id = memory.recent(1)[0]!.id;
    memory.appendDigest(digest("s", P1, P2, { stale: [{ id, reason: "gone" }] }));
    const t = memory.get([id])[0]!.staleFlag!.atMs;
    expect(memory.maintain(t + 91 * DAY_MS)?.deleted).toBe(1);
    expect(memory.pairedPaths(["src/a.ts"], 3)).toEqual([]);
  });
});

describe("proposals and stale flags", () => {
  test("proposals dedupe on the bullet without its dates, case or spacing", () => {
    const memory = writable();
    const propose = (n: number, bullet: string) => {
      const prev = n === 1 ? null : { uuid: `p-${n - 1}`, timestamp: "t" };
      expect(
        memory.appendDigest(
          digest(
            "s",
            prev,
            { uuid: `p-${n}`, timestamp: "t" },
            {
              proposals: [{ kind: "memory", bullet }],
            },
          ),
        ),
      ).toBe("appended");
    };
    propose(1, "- **Lock**: retry 2 s (2026-11-01)");
    propose(2, "- **lock**:   retry  2 s (2026-11-04)");
    propose(3, "- **Lock**: retry 2 s");
    expect(memory.stats("m", 0).pendingProposals).toBe(1);
    propose(4, "- **Lock**: retry 3 s");
    expect(memory.stats("m", 0).pendingProposals).toBe(2);
    propose(5, "- **Lock**: retry 2 s (2026-11-04 @0123456789ab)");
    propose(6, "- **Lock**: retry 2 s (2026-11-05 @0123456789abcdef0123456789abcdef01234567)");
    expect(memory.stats("m", 0).pendingProposals).toBe(2);
    propose(7, "- **Hash**: see @abcdef1 in the log");
    propose(8, "- **Hash**: see @abcdef2 in the log");
    expect(memory.stats("m", 0).pendingProposals).toBe(4);
  });

  test("a second flag on a stale row keeps the first", async () => {
    const memory = writable();
    memory.appendDigest(
      digest("s", null, P1, { observations: [obs({ title: "x", narrative: "n" })] }),
    );
    const x = memory.recent(1)[0]!.id;
    const before = Date.now();
    expect(memory.appendDigest(digest("s", P1, P2, { stale: [{ id: x, reason: "first" }] }))).toBe(
      "appended",
    );
    const first = memory.get([x])[0]!.staleFlag;
    expect(first?.reason).toBe("first");
    expect(first!.atMs).toBeGreaterThanOrEqual(before);
    await Bun.sleep(2);
    expect(
      memory.appendDigest(
        digest("s", P2, { uuid: "u-3", timestamp: "t" }, { stale: [{ id: x, reason: "second" }] }),
      ),
    ).toBe("appended");
    expect(memory.get([x])[0]!.staleFlag).toEqual(first);
    expect(memory.stats("m", 0).staleRows).toBe(1);
  });
});

describe("consolidation work", () => {
  /** Appends digests to one session, each chained on the last position. */
  function chain(memory: Memory): (over: Partial<DigestInput>) => void {
    let prev: Position | null = null;
    let n = 0;
    return (over) => {
      const next = { uuid: `c-${++n}`, timestamp: "2026-11-02T10:00:00.123Z" };
      expect(memory.appendDigest(digest("s", prev, next, over))).toBe("appended");
      prev = next;
    };
  }

  const B1 = "- **Lock**: retry 2 s, see `src/hooks/lib/lock.ts` (2026-11-01) é—日本";
  const B2 = "- Prefer black-box tests";
  const B3 = "- **Spool**: entries settle by link";

  /** p1..p3 proposed in that order; s1 (the later row) flagged before s2. */
  async function seeded() {
    const memory = writable();
    const append = chain(memory);
    append({
      observations: [
        obs({ title: "Row A", narrative: "lock waits ünïcode" }),
        obs({ title: "Row B", narrative: "spool narrative" }),
      ],
    });
    const [a, b] = memory
      .recent(2)
      .map((line) => line.id)
      .reverse() as [number, number];
    append({
      proposals: [{ kind: "memory", bullet: B1 }],
      stale: [{ id: b, reason: "B moved — 2026-11-02" }],
    });
    await Bun.sleep(2);
    append({
      proposals: [{ kind: "project_convention", bullet: B2 }],
      stale: [{ id: a, reason: "A gone" }],
    });
    await Bun.sleep(2);
    append({ proposals: [{ kind: "memory", bullet: B3 }] });
    const [p1, p2, p3] = memory.pending(20).proposals.map((p) => p.id) as [number, number, number];
    return { memory, append, p1, p2, p3, s1: b, s2: a };
  }

  test("pending returns proposals and stale rows oldest first, capped per list", async () => {
    const { memory, p1, p2, s1, s2 } = await seeded();
    expect(memory.pending(2)).toEqual({
      proposals: [
        { id: p1, kind: "memory", bullet: B1 },
        { id: p2, kind: "project_convention", bullet: B2 },
      ],
      stale: [
        { id: s1, title: "Row B", narrative: "spool narrative", reason: "B moved — 2026-11-02" },
        { id: s2, title: "Row A", narrative: "lock waits ünïcode", reason: "A gone" },
      ],
      lastStartMs: null,
      lastOkMs: null,
      lastOkHead: null,
    });
    expect(s1).toBeGreaterThan(s2);
  });

  test("an ok record applies its decisions and verdicts", async () => {
    const { memory, p1, p2, p3, s1, s2 } = await seeded();
    const t = Date.now() - 0.25;
    memory.recordConsolidation({
      outcome: "ok",
      edits: [],
      today: "2026-01-01",
      due: new Set(),
      startedMs: t,
      model: "m",
      costUsd: 0.003,
      sent: [p1, p2, p3],
      decided: [
        { id: p1, state: "accepted", reason: "r1" },
        { id: p2, state: "rejected", reason: "r2" },
      ],
      verdicts: [
        { id: s1, verdict: "confirmed" },
        { id: s2, verdict: "cleared" },
      ],
    });
    const work = memory.pending(20);
    expect(work.proposals).toEqual([{ id: p3, kind: "memory", bullet: B3 }]);
    expect(memory.stats("m", 0).pendingProposals).toBe(1);
    expect(memory.get([s1])[0]!.stale).toBe(true);
    expect(work.stale).toEqual([]);
    expect(memory.get([s2])[0]!.staleFlag).toBeNull();
    const query: SearchQuery = {
      text: "Row A",
      vector: null,
      limit: 5,
      type: null,
      sinceMs: null,
      files: null,
      stale: false,
      related: { seeds: [], neighbours: [] },
    };
    expect(memory.search(query).map((hit) => hit.line.id)).toEqual([s2]);
    expect(work.lastOkMs).toBe(t);
    expect(work.lastStartMs).toBe(t);
  });

  describe("bullet edits", () => {
    const HEAD = "0123456789abcdef0123";
    const ok = {
      outcome: "ok" as const,
      model: "m",
      costUsd: 0,
      head: HEAD,
      sent: [] as number[],
      decided: [] as { id: number; state: "accepted" | "rejected"; reason: string }[],
      verdicts: [] as { id: number; verdict: "confirmed" | "cleared" }[],
      today: "2026-05-05",
    };
    const bullet = (kind: "project_convention" | "memory", text: string) => ({
      kind,
      text,
      checkedDate: "2026-01-02",
      checkedSha: null,
    });
    /** A writable store holding live bullets 1 (convention "A"), 2 (memory "B") and 3 (memory "C"). */
    function withBullets(): Memory {
      const memory = writable();
      memory.importBullets([
        bullet("project_convention", "A"),
        bullet("memory", "B"),
        bullet("memory", "C"),
      ]);
      return memory;
    }

    test("an imported bullet whose text an archived bullet holds, in any case or spacing, is not stored", () => {
      const memory = withBullets();
      memory.recordConsolidation({
        ...ok,
        startedMs: Date.now(),
        due: new Set(),
        edits: [{ op: "remove", id: 3, reason: "gone" }],
      });
      memory.importBullets([bullet("memory", " c "), bullet("memory", "D")]);
      // An imported bullet ranks older than the rows the store already held.
      expect(memory.liveBullets().map((b) => [b.id, b.text])).toEqual([
        [4, "D"],
        [1, "A"],
        [2, "B"],
      ]);
    });

    test("an ok record's edits run as replaces and removes, then adds, then the due bullets' restamp", () => {
      const memory = withBullets();
      const skipped = memory.recordConsolidation({
        ...ok,
        startedMs: Date.now(),
        due: new Set([1, 2]),
        edits: [
          { op: "replace", id: 2, text: "B2", reason: "r", proposal: null },
          { op: "remove", id: 3, reason: "gone" },
          { op: "remove", id: 3, reason: "again" },
          { op: "remove", id: 99, reason: "x" },
          { op: "add", kind: "memory", text: "A", proposal: null },
          { op: "add", kind: "memory", text: "D", proposal: null },
          { op: "replace", id: 1, text: "a", reason: "same", proposal: null },
        ],
      });
      expect(skipped).toEqual([
        { edit: { op: "remove", id: 3, reason: "again" }, cause: "dead" },
        { edit: { op: "remove", id: 99, reason: "x" }, cause: "dead" },
        {
          edit: { op: "replace", id: 1, text: "a", reason: "same", proposal: null },
          cause: "duplicate-live",
        },
        {
          edit: { op: "add", kind: "memory", text: "A", proposal: null },
          cause: "duplicate-live",
        },
      ]);
      const live = memory.liveBullets();
      expect(live.map((b) => [b.id, b.text])).toEqual([
        [1, "A"],
        [4, "B2"],
        [5, "D"],
      ]);
      expect(live[0]).toMatchObject({ checkedDate: "2026-05-05", checkedSha: "0123456789ab" });
      expect(live[1]).toMatchObject({
        kind: "memory",
        checkedDate: "2026-05-05",
        checkedSha: "0123456789ab",
        proposalId: null,
      });
      expect(memory.bulletsById([2])[0]!.archived).toEqual({
        reason: "r",
        replacedBy: 4,
        atMs: expect.any(Number),
      });
      expect(memory.bulletsById([3])[0]!.archived).toMatchObject({ reason: "gone" });

      const again = memory.recordConsolidation({
        ...ok,
        startedMs: Date.now() + 1,
        due: new Set(),
        edits: [{ op: "add", kind: "memory", text: "C", proposal: null }],
      });
      expect(again.map((s) => s.cause)).toEqual(["duplicate-archived"]);
    });
  });

  describe("proposals settled by their edits", () => {
    const base = {
      outcome: "ok" as const,
      model: "m",
      costUsd: 0,
      verdicts: [],
      today: "2026-05-05",
      due: new Set<number>(),
    };

    test("a failing edit rolls back the other edits, the verdicts and the run record", async () => {
      const { memory, p1, s1 } = await seeded();
      const before = {
        runs: memory.consolidationRows({ beforeId: null, limit: 10 }),
        stale: memory.pending(20).stale,
        live: memory.liveBullets(),
      };
      expect(() =>
        memory.recordConsolidation({
          ...base,
          startedMs: 1000,
          sent: [p1],
          decided: [{ id: p1, state: "accepted", reason: "r" }],
          verdicts: [{ id: s1, verdict: "confirmed" }],
          edits: [
            { op: "add", kind: "memory", text: "Fine", proposal: p1 },
            { op: "add", kind: "user_preference", text: "P", proposal: null },
          ],
        }),
      ).toThrow();
      expect(memory.consolidationRows({ beforeId: null, limit: 10 })).toEqual(before.runs);
      expect(memory.pending(20).stale).toEqual(before.stale);
      expect(memory.liveBullets()).toEqual(before.live);

      // The failed run counted no attempt: p1 survives two counted runs and expires on the third.
      const sendP1 = (startedMs: number) =>
        memory.recordConsolidation({ ...base, startedMs, sent: [p1], decided: [], edits: [] });
      sendP1(2000);
      sendP1(3000);
      expect(memory.pending(20).proposals.map((p) => p.id)).toContain(p1);
      sendP1(4000);
      expect(memory.pending(20).proposals.map((p) => p.id)).not.toContain(p1);
    });

    test("an accepted verdict waits for its edit: skipped as dead, limit or duplicate-archived keeps it pending, duplicate-live decides it", async () => {
      const { memory, append, p1, p2, p3 } = await seeded();
      memory.importBullets([
        { kind: "memory", text: "Live", checkedDate: "2026-01-02", checkedSha: null },
        { kind: "memory", text: "Gone", checkedDate: "2026-01-02", checkedSha: null },
      ]);
      const gone = memory.liveBullets().find((b) => b.text === "Gone")!.id;
      memory.recordConsolidation({
        ...base,
        startedMs: 500,
        sent: [],
        decided: [],
        head: null,
        edits: [{ op: "remove", id: gone, reason: "r" }],
      });
      append({ proposals: [{ kind: "memory", bullet: "- gone" }] });
      const p4 = memory.pending(20).proposals.at(-1)!.id;
      const accepted = [p1, p2, p3, p4].map((id) => ({
        id,
        state: "accepted" as const,
        reason: "r",
      }));
      const skipped = memory.recordConsolidation({
        ...base,
        startedMs: 1000,
        sent: [p1, p2, p3, p4],
        decided: accepted,
        head: "a".repeat(40),
        edits: [
          { op: "add", kind: "memory", text: "X", proposal: p1 },
          { op: "replace", id: 99, text: "Y", reason: "r", proposal: p2 },
          { op: "add", kind: "memory", text: "live", proposal: p3 },
          { op: "add", kind: "memory", text: "gone", proposal: p4 },
        ],
      });
      expect(skipped.map((s) => s.cause)).toEqual(["dead", "duplicate-live", "duplicate-archived"]);
      expect(memory.pending(20).proposals.map((p) => p.id)).toEqual([p2, p4]);
      const states = Object.fromEntries(
        memory.proposalRows({ state: null, beforeId: null, limit: 10 }).map((r) => [r.id, r.state]),
      );
      expect(states).toEqual({
        [p1]: "accepted",
        [p2]: "pending",
        [p3]: "accepted",
        [p4]: "pending",
      });
      expect(memory.liveBullets().find((b) => b.text === "X")?.proposalId).toBe(p1);

      // The run counted one attempt against p2 and p4: two more counted runs expire them, not one.
      const sendWaiting = (startedMs: number) =>
        memory.recordConsolidation({ ...base, startedMs, sent: [p2, p4], decided: [], edits: [] });
      sendWaiting(2000);
      expect(memory.pending(20).proposals.map((p) => p.id)).toEqual([p2, p4]);
      sendWaiting(3000);
      expect(memory.pending(20).proposals).toEqual([]);
    });
  });

  test("the last ok run's commit is the newest ok run's, whatever runs came after or before", async () => {
    const { memory } = await seeded();
    const base = { model: "m", costUsd: 0, sent: [], decided: [], verdicts: [] };
    const A = "a".repeat(40);
    const B = "b".repeat(40);
    memory.recordConsolidation({
      ...base,
      outcome: "ok",
      edits: [],
      today: "2026-01-01",
      due: new Set(),
      startedMs: 3000,
      head: B,
    });
    memory.recordConsolidation({
      ...base,
      outcome: "ok",
      edits: [],
      today: "2026-01-01",
      due: new Set(),
      startedMs: 1000,
      head: A,
    });
    memory.recordConsolidation({ ...base, outcome: "retry", startedMs: 4000, head: A });
    expect(memory.pending(20)).toMatchObject({ lastOkMs: 3000, lastOkHead: B, lastStartMs: 4000 });
    memory.recordConsolidation({
      ...base,
      outcome: "ok",
      edits: [],
      today: "2026-01-01",
      due: new Set(),
      startedMs: 5000,
    });
    expect(memory.pending(20)).toMatchObject({ lastOkMs: 5000, lastOkHead: null });
  });

  test("three counted runs expire a pending proposal, a conflict counts nothing, and a closed proposal never returns", () => {
    const memory = writable();
    const append = chain(memory);
    append({
      proposals: [
        { kind: "memory", bullet: "- **Q1**: one" },
        { kind: "memory", bullet: "- **Q2**: two" },
        { kind: "memory", bullet: "- **Q3**: three" },
        { kind: "project_convention", bullet: "- **R**: drop it (2026-11-01)" },
      ],
    });
    const [q1, q2, q3, r] = memory.pending(20).proposals.map((p) => p.id) as [
      number,
      number,
      number,
      number,
    ];
    const base = { model: "m", costUsd: 0 };
    let started = Date.now();
    const okRun = (
      sent: number[],
      decided: { id: number; state: "accepted" | "rejected"; reason: string }[] = [],
    ) =>
      memory.recordConsolidation({
        ...base,
        startedMs: ++started,
        outcome: "ok",
        edits: [],
        today: "2026-01-01",
        due: new Set(),
        sent,
        decided,
        verdicts: [],
      });
    const pendingIds = () => memory.pending(20).proposals.map((p) => p.id);

    memory.recordConsolidation({ ...base, startedMs: ++started, outcome: "conflict" });
    okRun([q1, q2, q3, r], [{ id: r, state: "rejected", reason: "not durable" }]);
    memory.recordConsolidation({ ...base, startedMs: ++started, outcome: "retry", sent: [q1] });
    memory.recordConsolidation({ ...base, startedMs: ++started, outcome: "stopped", sent: [q2] });
    okRun([q3]);
    expect(pendingIds()).toEqual([q1, q2, q3]);

    memory.recordConsolidation({ ...base, startedMs: ++started, outcome: "rejected", sent: [q1] });
    expect(pendingIds()).toEqual([q2, q3]);
    expect(memory.stats("m", 0).pendingProposals).toBe(2);
    okRun([q2]);
    expect(pendingIds()).toEqual([q3]);
    expect(memory.stats("m", 0).pendingProposals).toBe(1);

    append({
      proposals: [
        { kind: "project_convention", bullet: "- **R**: drop it (2026-11-04)" },
        { kind: "memory", bullet: "- **Q1**: one (2026-11-04)" },
      ],
    });
    expect(pendingIds()).toEqual([q3]);
    expect(memory.stats("m", 0).pendingProposals).toBe(1);
  });

  test("consolidation cost counts by start time, and stats names the latest run by start, then id", () => {
    const memory = writable();
    const t = Date.now();
    chain(memory)({ costUsd: 0.002 });
    memory.recordConsolidation({
      outcome: "ok",
      edits: [],
      today: "2026-01-01",
      due: new Set(),
      startedMs: t,
      model: "m",
      costUsd: 0.003,
      sent: [],
      decided: [],
      verdicts: [],
    });
    memory.recordConsolidation({
      outcome: "conflict",
      startedMs: t - 10_000,
      model: null,
      costUsd: 0.004,
    });
    const stats = memory.stats("m", t - 5_000);
    expect(Math.abs(stats.costUsdSince - 0.005)).toBeLessThan(1e-9);
    expect(stats.lastConsolidation).toEqual({ startedMs: t, outcome: "ok" });
    memory.recordConsolidation({
      outcome: "stopped",
      startedMs: t,
      model: "m",
      costUsd: 0,
      sent: [],
    });
    expect(memory.stats("m", t - 5_000).lastConsolidation).toEqual({
      startedMs: t,
      outcome: "stopped",
    });
  });
});

describe("read methods", () => {
  test("ownSessions lists sessions with an own digest and a position, oldest position first, and leaves out share-only sessions", () => {
    const memory = writable();
    memory.appendDigest(digest("a", null, P2));
    memory.appendDigest(digest("b", null, P1));
    memory.appendDigest(digest("c", null, P1, { origin: "other", originId: null }));
    expect(memory.ownSessions()).toEqual([
      { id: "b", transcriptPath: "/t/b.jsonl", position: P1 },
      { id: "a", transcriptPath: "/t/a.jsonl", position: P2 },
    ]);
  });

  test("withOwnSessions holds the store's write lock while its function runs", () => {
    const file = tmpFile();
    const memory = writable(file);
    memory.appendDigest(digest("a", null, P2));
    memory.appendDigest(digest("b", null, P1));
    const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite;
    const other = new mod.DatabaseSync(file, { timeout: 0 });
    try {
      const seen = memory.withOwnSessions((sessions) => {
        let code: unknown = null;
        try {
          other.exec("BEGIN IMMEDIATE");
        } catch (err) {
          code = (err as { errcode?: unknown }).errcode;
        }
        return { sessions, code };
      });
      expect(seen.code).toBe(5);
      expect(seen.sessions).toEqual(memory.ownSessions());
      other.exec("BEGIN IMMEDIATE");
      other.exec("ROLLBACK");
    } finally {
      other.close();
    }
  });

  test("withOwnSessions releases the lock when its function throws", () => {
    const file = tmpFile();
    const memory = writable(file);
    expect(() =>
      memory.withOwnSessions(() => {
        throw new Error("boom");
      }),
    ).toThrow("boom");
    const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite;
    const other = new mod.DatabaseSync(file, { timeout: 0 });
    try {
      other.exec("BEGIN IMMEDIATE");
      other.exec("ROLLBACK");
    } finally {
      other.close();
    }
  });

  test("return the seeded rows", async () => {
    const memory = writable();
    expect(memory.latestNextSteps()).toBeNull();
    expect(memory.stats("m1", 0)).toEqual({
      observations: 0,
      unembedded: 0,
      lastDigestMs: null,
      costUsdSince: 0,
      pendingProposals: 0,
      staleRows: 0,
      lastConsolidation: null,
    });
    const n1 = { uuid: "a", timestamp: "2026-11-02T10:00:00.000Z" };
    memory.appendDigest(
      digest("s1", null, n1, {
        costUsd: 0.01,
        summary: summary("None."),
        observations: [
          obs({
            type: "bugfix",
            title: "T1",
            narrative: "N1",
            facts: ["f1"],
            filesRead: ["src/a.ts"],
          }),
        ],
      }),
    );
    expect(memory.latestNextSteps()).toBeNull();
    await Bun.sleep(2);
    const t2 = Date.now();
    const d2 = {
      request: "R2",
      investigated: "I2",
      learned: "L2",
      completed: "C2",
      next_steps: " none ",
    };
    memory.appendDigest(
      digest(
        "s1",
        n1,
        { uuid: "b", timestamp: "2026-11-02T10:01:00.000Z" },
        {
          costUsd: 0.02,
          summary: d2,
          observations: [
            obs({
              type: "feature",
              title: "T2",
              narrative: "N2",
              filesRead: ["src/a.ts"],
              filesModified: ["src/a.ts"],
            }),
          ],
        },
      ),
    );
    expect(memory.latestNextSteps()).toBeNull();
    await Bun.sleep(2);
    const t3 = Date.now();
    memory.appendDigest(
      digest(
        "s2",
        null,
        { uuid: "c", timestamp: "2026-11-02T10:02:00.000Z" },
        {
          costUsd: 0.04,
          summary: summary("Ship it."),
          observations: [
            obs({ type: "change", title: "T3", narrative: "N3", filesModified: ["src/b.ts"] }),
            obs({ type: "decision", title: "T4", narrative: "N4" }),
          ],
        },
      ),
    );
    expect(memory.latestNextSteps()).toBe("Ship it.");

    const ids = (rows: { id: number }[] | null) => rows?.map((r) => r.id) ?? null;
    expect(ids(memory.recent(3))).toEqual([4, 3, 2]);
    expect(ids(memory.timeline(2, 1))).toEqual([1, 2, 3]);
    expect(ids(memory.timeline(4, 5))).toEqual([1, 2, 3, 4]);
    expect(memory.timeline(99, 1)).toBeNull();
    expect(ids(memory.get([3, 99, 1]))).toEqual([3, 1]);
    expect(memory.get([1])[0]).toMatchObject({
      sessionId: "s1",
      facts: ["f1"],
      filesRead: ["src/a.ts"],
      filesModified: [],
    });
    expect(ids(memory.fileHistory(["src/a.ts"], 5))).toEqual([2, 1]);
    expect(ids(memory.fileHistory(["src/a.ts"], 1))).toEqual([2]);
    expect(memory.latestSummary("s1")).toEqual(d2);
    expect(memory.latestSummary("zz")).toBeNull();

    const stats = memory.stats("m1", t2);
    expect(stats.observations).toBe(4);
    expect(stats.unembedded).toBe(4);
    expect(stats.lastDigestMs!).toBeGreaterThanOrEqual(t3);
    expect(Math.abs(stats.costUsdSince - 0.06)).toBeLessThan(1e-9);

    const pending = memory.unembedded("m1", 10);
    expect(ids(pending)).toEqual([1, 2, 3, 4]);
    expect(pending[0]!.text).toBe("T1\nN1");
    const vector = new Float32Array([0.1, -2.5e-8, 3.4e38, Number.NaN]);
    memory.putVectors("m1", [{ id: 1, vector }]);
    expect(ids(memory.unembedded("m1", 10))).toEqual([2, 3, 4]);
    expect(memory.stats("m1", t2).unembedded).toBe(3);
    memory.putVectors("m2", [{ id: 1, vector }]);
    expect(ids(memory.unembedded("m1", 10))).toEqual([1, 2, 3, 4]);
    expect(ids(memory.unembedded("m2", 10))).toEqual([2, 3, 4]);
  });
});

describe("search", () => {
  const P = { uuid: "u", timestamp: "2026-11-02T10:00:00.000Z" };
  let digests = 0;

  /** Appends one digest holding these observations and returns their ids in order. */
  function seed(memory: Memory, observations: NewObservation[]): number[] {
    const before = memory.recent(1)[0]?.id ?? 0;
    const sessionId = `seed-${++digests}`;
    memory.appendDigest(digest(sessionId, null, P, { observations }));
    return memory
      .recent(observations.length)
      .map((r) => r.id)
      .filter((id) => id > before)
      .reverse();
  }

  function query(over: Partial<SearchQuery> & { text: string }): SearchQuery {
    return {
      vector: null,
      limit: 10,
      type: null,
      sinceMs: null,
      files: null,
      stale: false,
      related: { seeds: [], neighbours: [] },
      ...over,
    };
  }

  const vec = (...values: number[]) => new Float32Array(values);
  const ids = (hits: { line: { id: number } }[]) => hits.map((h) => h.line.id);

  function abc(memory: Memory) {
    const [a, b, c] = seed(memory, [
      obs({ title: "first row", narrative: "plain" }),
      obs({ title: "zebra row", narrative: "plain" }),
      obs({ title: "third row", narrative: "plain" }),
    ]) as [number, number, number];
    memory.putVectors("m1", [
      { id: a, vector: vec(1, 0, 0) },
      { id: b, vector: vec(0.8, 0.6, 0) },
      { id: c, vector: vec(0, 1, 0) },
    ]);
    return { a, b, c };
  }

  test("fuses the keyword and vector lists by reciprocal rank", () => {
    const memory = writable();
    const { a, b, c } = abc(memory);
    const hits = memory.search(
      query({ text: "zebra", vector: { model: "m1", values: vec(1, 0, 0) } }),
    );
    expect(ids(hits)).toEqual([b, a, c]);
    expect(hits[0]!.line).toEqual(memory.recent(10).find((r) => r.id === b)!);
  });

  test("an equal fused score goes to the newest row", () => {
    const memory = writable();
    const [x, y] = seed(memory, [
      obs({ title: "older row", narrative: "n" }),
      obs({ title: "zebra row", narrative: "n" }),
    ]) as [number, number];
    memory.putVectors("m1", [{ id: x, vector: vec(1, 0, 0) }]);
    expect(
      ids(memory.search(query({ text: "zebra", vector: { model: "m1", values: vec(1, 0, 0) } }))),
    ).toEqual([y, x]);
  });

  test("an empty keyword list leaves vector order, and each list stops at 50", () => {
    const memory = writable();
    const { a, b, c } = abc(memory);
    const near = { model: "m1", values: vec(1, 0, 0) };
    expect(ids(memory.search(query({ text: "qqqq", vector: near })))).toEqual([a, b, c]);
    const many = seed(
      memory,
      Array.from({ length: 57 }, (_, i) => obs({ title: `bulk ${i}`, narrative: "n" })),
    );
    memory.putVectors(
      "m1",
      many.map((id, i) => ({ id, vector: vec(1, i, 0) })),
    );
    expect(memory.search(query({ text: "qqqq", vector: near, limit: 100 })).length).toBe(50);
    seed(
      memory,
      Array.from({ length: 55 }, (_, i) =>
        obs({ title: `hub row ${i}`, narrative: "plain", filesModified: ["src/hub.ts"] }),
      ),
    );
    const hub = { seeds: ["src/hub.ts"], neighbours: [] };
    expect(memory.search(query({ text: "nomatch", related: hub, limit: 100 })).length).toBe(50);
  });

  test("without a usable vector, keyword search runs AND, then OR when AND finds nothing", () => {
    const memory = writable();
    const [first, second] = seed(memory, [
      obs({ title: "alpha beta", narrative: "n" }),
      obs({ title: "beta gamma", narrative: "n" }),
    ]) as [number, number];
    expect(ids(memory.search(query({ text: "alpha delta" })))).toEqual([first]);
    memory.putVectors("m1", [{ id: first, vector: vec(1, 0, 0) }]);
    const hits = memory.search(
      query({ text: "beta", vector: { model: "other", values: vec(1, 0, 0) } }),
    );
    expect(ids(hits).sort()).toEqual([first, second].sort());
  });

  test("type, since and file filter both lists, and limit caps the result", async () => {
    const memory = writable();
    const [r1] = seed(memory, [
      obs({ type: "bugfix", title: "kiwi one", narrative: "n", filesRead: ["src/a.ts"] }),
    ]) as [number];
    await Bun.sleep(2);
    const t2 = Date.now();
    const [r2, r3] = seed(memory, [
      obs({ type: "feature", title: "kiwi two", narrative: "n", filesModified: ["src/b.ts"] }),
      obs({ type: "bugfix", title: "plain three", narrative: "n", filesRead: ["src/b.ts"] }),
    ]) as [number, number];
    memory.putVectors("m1", [
      { id: r1, vector: vec(1, 0, 0) },
      { id: r2, vector: vec(0, 1, 0) },
      { id: r3, vector: vec(1, 0, 0) },
    ]);
    const hybrid = (over: Partial<SearchQuery>) =>
      ids(
        memory.search(
          query({ text: "kiwi", vector: { model: "m1", values: vec(1, 0, 0) }, ...over }),
        ),
      ).sort();
    expect(hybrid({})).toEqual([r1, r2, r3].sort());
    expect(hybrid({ type: "bugfix" })).toEqual([r1, r3].sort());
    expect(hybrid({ type: "feature" })).toEqual([r2]);
    expect(hybrid({ sinceMs: t2 })).toEqual([r2, r3].sort());
    expect(hybrid({ files: ["src/b.ts"] })).toEqual([r2, r3].sort());
    expect(hybrid({ files: ["src/a.ts"] })).toEqual([r1]);
    expect(hybrid({ files: ["src/a.ts", "src/b.ts"] })).toEqual([r1, r2, r3].sort());
    expect(hybrid({ limit: 2 }).length).toBe(2);
    expect(ids(memory.search(query({ text: "kiwi", type: "feature" })))).toEqual([r2]);
  });

  test("a graph list of rows linked to seed and neighbour files fuses with the others", () => {
    const memory = writable();
    const [k1, g1, g2, g3] = seed(memory, [
      obs({ title: "walrus tusk", narrative: "plain" }),
      obs({
        type: "bugfix",
        title: "seed row",
        narrative: "plain",
        filesModified: ["src/seed.ts"],
      }),
      obs({ title: "near row", narrative: "plain", filesRead: ["src/near.ts"] }),
      obs({ title: "both row", narrative: "plain", filesRead: ["src/seed.ts", "src/near.ts"] }),
    ]) as [number, number, number, number];
    const R = { seeds: ["src/seed.ts"], neighbours: [{ path: "src/near.ts", weight: 0.5 }] };
    const found = (over: Partial<SearchQuery> & { text: string }) =>
      ids(memory.search(query(over)));
    expect(found({ text: "walrus", related: R })).toEqual([k1, g3, g1, g2]);
    expect(found({ text: "walrus zzzz", related: R })).toEqual([k1, g3, g1, g2]);
    expect(found({ text: "walrus", related: R, type: "discovery" })).toEqual([k1, g3, g2]);
    expect(found({ text: "walrus", related: R, files: ["src/near.ts"] })).toEqual([g3, g2]);
    expect(found({ text: "walrus" })).toEqual([k1]);
    memory.putVectors("m1", [{ id: g1, vector: vec(1, 0, 0) }]);
    const near = { model: "m1", values: vec(1, 0, 0) };
    expect(found({ text: "walrus", vector: near, related: R })).toEqual([g1, k1, g3, g2]);
    expect(found({ text: "walrus zzzz", vector: near, related: R })).toEqual([g1, g3, g2]);
  });

  test("a file splits its weight over its rows, so a widely linked file counts little toward each", () => {
    const memory = writable();
    const [lone, w1, w2, w3] = seed(memory, [
      obs({ title: "lone row", narrative: "plain", filesRead: ["src/rare.ts"] }),
      obs({ title: "wide one", narrative: "plain", filesRead: ["src/wide.ts"] }),
      obs({ title: "wide two", narrative: "plain", filesModified: ["src/wide.ts"] }),
      obs({ title: "wide three", narrative: "plain", filesRead: ["src/wide.ts"] }),
    ]) as [number, number, number, number];
    const related = { seeds: ["src/wide.ts"], neighbours: [{ path: "src/rare.ts", weight: 0.5 }] };
    expect(ids(memory.search(query({ text: "nomatch", related })))).toEqual([lone, w3, w2, w1]);
  });

  test("the graph list honours since and stale", async () => {
    const memory = writable();
    const [a1] = seed(memory, [
      obs({ title: "old row", narrative: "plain", filesModified: ["src/seed.ts"] }),
    ]) as [number];
    await Bun.sleep(2);
    const t2 = Date.now();
    const [a2, a3] = seed(memory, [
      obs({ title: "new row", narrative: "plain", filesModified: ["src/seed.ts"] }),
      obs({ title: "gone row", narrative: "plain", filesModified: ["src/seed.ts"] }),
    ]) as [number, number];
    memory.appendDigest(digest("flag-a3", null, P, { stale: [{ id: a3, reason: "gone" }] }));
    expect(memory.get([a3])[0]!.stale).toBe(true);
    const S = { seeds: ["src/seed.ts"], neighbours: [] };
    const found = (over: Partial<SearchQuery>) =>
      ids(memory.search(query({ text: "nomatch", related: S, ...over })));
    expect(found({})).toEqual([a2, a1]);
    expect(found({ sinceMs: t2 })).toEqual([a2]);
    expect(found({ stale: true })).toEqual([a3, a2, a1]);
    expect(found({ stale: true, sinceMs: t2 })).toEqual([a3, a2]);
  });

  test("raw query text never parses as FTS5 syntax", () => {
    const memory = writable();
    const [and, near, maxTurns, lock] = seed(memory, [
      obs({ title: "this and that", narrative: "n" }),
      obs({ title: "near the end", narrative: "n" }),
      obs({ title: "max turns flag", narrative: "n" }),
      obs({ title: "lock file writes", narrative: "n" }),
    ]) as [number, number, number, number];
    const keyword = (text: string) => ids(memory.search(query({ text })));
    expect(keyword('"')).toEqual([]);
    expect(keyword("*")).toEqual([]);
    expect(keyword("-")).toEqual([]);
    expect(keyword("AND")).toEqual([and]);
    expect(keyword("NEAR(")).toEqual([near]);
    expect(keyword("--max-turns")).toEqual([maxTurns]);
    expect(keyword("lock *")).toEqual([lock]);
  });

  test("keyword search orders by bm25, with equal scores to the newest", () => {
    const memory = writable();
    const [strong, older, newer] = seed(memory, [
      obs({ title: "beta beta", narrative: "n" }),
      obs({ title: "beta one", narrative: "n" }),
      obs({ title: "beta two", narrative: "n" }),
    ]) as [number, number, number];
    expect(ids(memory.search(query({ text: "beta" })))).toEqual([strong, newer, older]);
  });

  test("a hybrid query with no AND match keeps observations that match at least two content terms", async () => {
    const memory = writable();
    const [v, w, r, x, y, b, z] = seed(memory, [
      obs({ title: "anchor row", narrative: "plain" }),
      obs({ title: "walrus tusk", narrative: "plain" }),
      obs({ title: "harbor retry", narrative: "plain" }),
      obs({ title: "ivory comb", narrative: "carved" }),
      obs({ title: "ivory comb", narrative: "plain" }),
      obs({ type: "bugfix", title: "narwhal horn", narrative: "plain", filesRead: ["src/b.ts"] }),
      obs({ title: "narwhal horn", narrative: "stale" }),
    ]) as [number, number, number, number, number, number, number];
    memory.appendDigest(digest("flag-z", null, P, { stale: [{ id: z, reason: "gone" }] }));
    memory.putVectors("m1", [{ id: v, vector: vec(1, 0, 0) }]);
    const hybrid = (text: string, over: Partial<SearchQuery> = {}) =>
      ids(memory.search(query({ text, vector: { model: "m1", values: vec(1, 0, 0) }, ...over })));
    expect(hybrid("walrus tusk zzzz")).toEqual([w, v]);
    expect(hybrid("ivory comb carved")).toEqual([x, v]);
    expect(hybrid("ivory comb carved zzzz")).toEqual([x, v, y]);
    expect(hybrid("walrus zzzz")).toEqual([v]);
    expect(hybrid("retry retries zzzz")).toEqual([r, v]);
    expect(hybrid("the walrus")).toEqual([w, v]);
    expect(hybrid("The? walrus")).toEqual([w, v]);
    expect(hybrid("the -- walrus")).toEqual([w, v]);
    expect(hybrid("Walrus walrus, zzzz")).toEqual([v]);
    expect(hybrid("éwalrus walrus tusk")).toEqual([v]);
    expect(hybrid("(walrus) tusk? zzzz")).toEqual([w, v]);
    expect(hybrid("the of and")).toEqual([v]);
    expect(hybrid("narwhal horn zzzz")).toEqual([b, v]);
    expect(hybrid("narwhal horn zzzz", { type: "discovery" })).toEqual([v]);
    expect(hybrid("narwhal horn zzzz", { files: ["src/b.ts"], stale: true })).toEqual([b]);
    expect(hybrid("narwhal horn zzzz", { stale: true })).toEqual([z, v, b]);

    await Bun.sleep(2);
    const t2 = Date.now();
    const [n] = seed(memory, [obs({ title: "newer anchor", narrative: "plain" })]) as [number];
    memory.putVectors("m1", [{ id: n, vector: vec(0, 1, 0) }]);
    expect(
      ids(
        memory.search(
          query({ text: "walrus tusk zzzz", vector: { model: "m1", values: vec(0, 1, 0) } }),
        ),
      ),
    ).toEqual([n, w, v]);
    expect(hybrid("walrus tusk zzzz", { sinceMs: t2 })).toEqual([n]);

    seed(
      memory,
      Array.from({ length: 55 }, (_, i) => obs({ title: `bulk pair ${i}`, narrative: "plain" })),
    );
    expect(hybrid("bulk pair zzzz", { limit: 100 }).length).toBe(52);
  });

  test("a hybrid partial match counts only the first 32 content terms", () => {
    const memory = writable();
    const [v, c] = seed(memory, [
      obs({ title: "anchor row", narrative: "plain" }),
      obs({ title: "omega kiwi", narrative: "plain" }),
    ]) as [number, number];
    memory.putVectors("m1", [{ id: v, vector: vec(1, 0, 0) }]);
    const hybrid = (text: string) =>
      ids(memory.search(query({ text, vector: { model: "m1", values: vec(1, 0, 0) } })));
    const fill = (k: number) =>
      Array.from({ length: k }, (_, i) => `f${String(i + 2).padStart(2, "0")}`).join(" ");
    expect(hybrid(`kiwi ${fill(31)} omega`)).toEqual([v]);
    expect(hybrid(`kiwi ${fill(30)} omega`)).toEqual([c, v]);
    expect(hybrid(`the kiwi ${fill(30)} omega`)).toEqual([c, v]);
    const words = Array.from({ length: 600 }, (_, i) => `g${String(i + 1).padStart(3, "0")}`);
    expect(hybrid(words.join(" "))).toEqual([v]);
  });
});
