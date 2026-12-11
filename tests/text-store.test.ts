import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type * as sqlite from "node:sqlite";
import { fillWithin } from "../src/daemon/text-fill.ts";
import {
  failedOpen,
  openTextForWrite,
  sessionTextOn,
  type TextWriter,
  type WithSessions,
} from "../src/daemon/text-store.ts";
import type { OwnSession, Position } from "../src/hooks/lib/memory.ts";
import { FIXTURE } from "./fake-claude.ts";
import { cleanup, readSessionText, sessionTextBytes, tempDir } from "./helpers.ts";

afterEach(cleanup);

function storeRoot(): string {
  const root = tempDir("crank-text-store-");
  fs.mkdirSync(path.join(root, ".crank"));
  return root;
}

const file = (root: string) => path.join(root, ".crank", "sessions.db");

/** A second connection to the store's file; SQLite enforces locks between two connections of one process. */
function holder(root: string): sqlite.DatabaseSync {
  const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite;
  return new mod.DatabaseSync(file(root));
}

describe("failedOpen", () => {
  test("an extended SQLite code reads as its primary code", () => {
    // 261 SQLITE_BUSY_RECOVERY, 517 SQLITE_BUSY_SNAPSHOT, 267 SQLITE_CORRUPT_VTAB, 779 SQLITE_CORRUPT_INDEX.
    for (const errcode of [5, 261, 517]) expect(failedOpen({ errcode })).toBe("busy");
    for (const errcode of [26, 11, 267, 779]) expect(failedOpen({ errcode })).toBe("damaged");
    for (const err of [{ errcode: 14 }, new Error("no code"), null])
      expect(failedOpen(err)).toBe("unreadable");
  });
});

describe("openTextForWrite", () => {
  test("a current store opens while another connection holds its write lock", () => {
    const root = storeRoot();
    const created = openTextForWrite(root);
    expect(created.status).toBe("open");
    if (created.status === "open") created.store.close();
    const other = holder(root);
    other.exec("BEGIN IMMEDIATE");
    try {
      const opened = openTextForWrite(root, 100);
      expect(opened.status).toBe("open");
      if (opened.status === "open") opened.store.close();
    } finally {
      other.exec("ROLLBACK");
      other.close();
    }
  });

  test("a new store whose creation another connection blocks reads busy", () => {
    const root = storeRoot();
    const other = holder(root);
    other.exec("BEGIN IMMEDIATE");
    try {
      const started = Date.now();
      const opened = openTextForWrite(root, 100);
      expect(opened.status).toBe("busy");
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      other.exec("ROLLBACK");
      other.close();
    }
  });

  test("a file that is not a database reads damaged", () => {
    const root = storeRoot();
    fs.writeFileSync(file(root), "not a database");
    expect(openTextForWrite(root, 100).status).toBe("damaged");
    expect(fs.readFileSync(file(root), "utf8")).toBe("not a database");
  });
});

const pos = (nn: number): Position => {
  const s = String(nn).padStart(2, "0");
  return { uuid: `u${s}`, timestamp: `2026-01-02T03:04:${s}.000Z` };
};

function writer(root: string): TextWriter {
  const opened = openTextForWrite(root);
  if (opened.status !== "open") throw new Error(`expected open, got ${opened.status}`);
  return opened.store;
}

describe("a text write", () => {
  test("reads the switch inside its lock", () => {
    const root = storeRoot();
    const store = writer(root);
    try {
      fs.writeFileSync(
        path.join(root, ".crank", "config.local.json"),
        JSON.stringify({ session_text: false }),
      );
      const stretch = { sessionId: "s1", from: null, to: pos(29) };
      expect(store.keep(stretch, "x", null)).toBe("off");
      expect(store.mark(stretch, "skipped")).toBe("off");
      expect(readSessionText(root)).toEqual({ deltas: [], coverage: [] });
    } finally {
      store.close();
    }
  });

  test("keep of a stretch whose end is already stored adds no row, keeps the stored text and moves coverage to it", () => {
    const root = storeRoot();
    const store = writer(root);
    try {
      expect(store.keep({ sessionId: "s1", from: null, to: pos(29) }, "first", null)).toBe(
        "written",
      );
      expect(store.mark({ sessionId: "s1", from: pos(29), to: pos(28) }, "skipped")).toBe(
        "written",
      );
      const stored = readSessionText(root)?.deltas;
      expect(
        store.keep({ sessionId: "s1", from: pos(28), to: pos(29) }, "second", {
          id: 7,
          createdAt: 1,
        }),
      ).toBe("written");
      const after = readSessionText(root);
      expect(after?.deltas).toEqual(stored);
      expect(after?.deltas.map((d) => d.text)).toEqual(["first"]);
      expect(after?.coverage).toMatchObject([
        { session_id: "s1", through_uuid: "u29", outcome: "kept", ahead_of: null },
      ]);
    } finally {
      store.close();
    }
  });

  test("whose start is not the stored coverage misses", () => {
    const root = storeRoot();
    const store = writer(root);
    try {
      expect(store.keep({ sessionId: "s1", from: null, to: pos(19) }, "a", null)).toBe("written");
      expect(store.keep({ sessionId: "s1", from: null, to: pos(29) }, "b", null)).toBe("missed");
      expect(store.mark({ sessionId: "s1", from: null, to: pos(29) }, "skipped")).toBe("missed");
      expect(readSessionText(root)?.deltas.length).toBe(1);
    } finally {
      store.close();
    }
  });
});

const session = (id: string, nn: number) => ({
  id,
  transcriptPath: `/t/${id}.jsonl`,
  position: pos(nn),
});

const localConfig = (root: string) => path.join(root, ".crank", "config.local.json");

/** Stands in for `memory.db`'s lock: runs the function over `sessions` with nothing held. */
const held =
  (sessions: OwnSession[]): WithSessions =>
  (fn) =>
    fn(sessions);

describe("turnOn", () => {
  test("marks possibly-behind sessions skipped and sets the switch in one transaction", () => {
    const root = storeRoot();
    const store = writer(root);
    try {
      expect(store.keep({ sessionId: "s2", from: null, to: pos(29) }, "kept", null)).toBe(
        "written",
      );
      fs.writeFileSync(localConfig(root), JSON.stringify({ digest: true, session_text: false }));
      expect(store.turnOn(held([session("s1", 29), session("s2", 29)]))).toBe(1);
      expect(readSessionText(root)?.coverage).toMatchObject([
        { session_id: "s1", through_uuid: "u29", outcome: "skipped" },
        { session_id: "s2", through_uuid: "u29", outcome: "kept" },
      ]);
      expect(JSON.parse(fs.readFileSync(localConfig(root), "utf8"))).toEqual({ digest: true });
    } finally {
      store.close();
    }
  });

  test("marks nothing and writes nothing when the switch already reads on", () => {
    const root = storeRoot();
    const store = writer(root);
    try {
      expect(store.turnOn(held([session("s1", 29)]))).toBe(0);
      expect(readSessionText(root)?.coverage).toEqual([]);
    } finally {
      store.close();
    }
  });

  test("keeps the marks and leaves the switch off when the switch cannot be written", () => {
    const root = storeRoot();
    const store = writer(root);
    try {
      fs.mkdirSync(localConfig(root));
      expect(() => store.turnOn(held([session("s1", 29)]))).toThrow();
      expect(readSessionText(root)?.coverage).toMatchObject([
        { session_id: "s1", through_uuid: "u29", outcome: "skipped" },
      ]);
      expect(sessionTextOn(root)).toBe(false);
    } finally {
      store.close();
    }
  });

  test("rolls the marks back when the sessions cannot be read", () => {
    const root = storeRoot();
    const store = writer(root);
    try {
      fs.writeFileSync(localConfig(root), JSON.stringify({ session_text: false }));
      expect(() =>
        store.turnOn(() => {
          throw new Error("memory.db is locked");
        }),
      ).toThrow("memory.db is locked");
      expect(readSessionText(root)?.coverage).toEqual([]);
      expect(sessionTextOn(root)).toBe(false);
    } finally {
      store.close();
    }
  });

  test("a digest's text write waits out the marks, then misses and stores nothing for the off period", () => {
    const root = storeRoot();
    const store = writer(root);
    const digestJob = openTextForWrite(root, 0);
    if (digestJob.status !== "open") throw new Error(digestJob.status);
    try {
      fs.writeFileSync(localConfig(root), JSON.stringify({ session_text: false }));
      const digested = { sessionId: "s1", from: null, to: pos(29) };
      expect(
        store.turnOn((fn) => {
          expect(() => digestJob.store.keep(digested, "off-period text", null)).toThrow();
          return fn([session("s1", 29)]);
        }),
      ).toBe(1);
      expect(digestJob.store.keep(digested, "off-period text", null)).toBe("missed");
      expect(readSessionText(root)).toMatchObject({
        deltas: [],
        coverage: [{ session_id: "s1", through_uuid: "u29", outcome: "skipped" }],
      });
    } finally {
      digestJob.store.close();
      store.close();
    }
  });

  test("moves a session with coverage unless its transcript puts the position before it", () => {
    const root = storeRoot();
    const store = writer(root);
    const transcript = path.join(root, "t.jsonl");
    const records = ["a1", "a2", "a3"].map((uuid) =>
      JSON.stringify({
        type: "user",
        uuid,
        timestamp: "2026-01-02T03:04:02.000Z",
        message: { content: uuid },
      }),
    );
    fs.writeFileSync(transcript, records.join("\n") + "\n");
    const at = (uuid: string) => ({ uuid, timestamp: "2026-01-02T03:04:02.000Z" });
    const covering = (id: string, uuid: string) => {
      expect(store.keep({ sessionId: id, from: null, to: at(uuid) }, "x", null)).toBe("written");
    };
    try {
      covering("later", "a3");
      covering("earlier", "a1");
      covering("unread", "a1");
      const own = (id: string, uuid: string, transcriptPath: string) => ({
        id,
        transcriptPath,
        position: at(uuid),
      });
      fs.writeFileSync(localConfig(root), JSON.stringify({ session_text: false }));
      expect(
        store.turnOn(
          held([
            own("later", "a2", transcript),
            own("earlier", "a2", transcript),
            own("unread", "a2", path.join(root, "gone.jsonl")),
          ]),
        ),
      ).toBe(2);
      expect(readSessionText(root)?.coverage).toMatchObject([
        { session_id: "earlier", through_uuid: "a2", outcome: "skipped" },
        { session_id: "later", through_uuid: "a3", outcome: "kept" },
        { session_id: "unread", through_uuid: "a2", outcome: "skipped" },
      ]);
    } finally {
      store.close();
    }
  });
});

describe("turnOff", () => {
  test("writes the switch inside a write transaction, so it waits for another writer", () => {
    const root = storeRoot();
    const opened = openTextForWrite(root, 100);
    if (opened.status !== "open") throw new Error(opened.status);
    const other = holder(root);
    other.exec("BEGIN IMMEDIATE");
    try {
      expect(() => opened.store.turnOff()).toThrow();
      expect(fs.existsSync(localConfig(root))).toBe(false);
    } finally {
      other.exec("ROLLBACK");
      other.close();
    }
    try {
      opened.store.turnOff();
      expect(JSON.parse(fs.readFileSync(localConfig(root), "utf8"))).toEqual({
        session_text: false,
      });
    } finally {
      opened.store.close();
    }
  });
});

describe("purge", () => {
  const SECRET = "needle-text-that-must-not-survive";

  test("deletes every row, moves coverage, and compact leaves the text in none of the file's bytes", () => {
    const root = storeRoot();
    const store = writer(root);
    try {
      expect(
        store.keep(
          { sessionId: "s1", from: null, to: pos(19) },
          `${SECRET} ${"x".repeat(9000)}`,
          null,
        ),
      ).toBe("written");
      expect(store.keep({ sessionId: "s2", from: null, to: pos(29) }, SECRET, null)).toBe(
        "written",
      );
      expect(sessionTextBytes(root).includes(SECRET)).toBe(true);
      expect(store.purge(held([session("s1", 19), session("s2", 29), session("s3", 39)]))).toBe(2);
      store.compact();
      expect(readSessionText(root)?.deltas).toEqual([]);
      expect(readSessionText(root)?.coverage).toMatchObject([
        { session_id: "s1", through_uuid: "u19", outcome: "purged" },
        { session_id: "s2", through_uuid: "u29", outcome: "purged" },
        { session_id: "s3", through_uuid: "u39", outcome: "purged" },
      ]);
      expect(sessionTextBytes(root).includes(SECRET)).toBe(false);
    } finally {
      store.close();
    }
  });

  test("compact fails while another connection holds a read open, since the log still holds the text", () => {
    const root = storeRoot();
    const opened = openTextForWrite(root, 100);
    if (opened.status !== "open") throw new Error(opened.status);
    const store = opened.store;
    const reader = holder(root);
    try {
      store.keep({ sessionId: "s1", from: null, to: pos(19) }, SECRET, null);
      reader.exec("BEGIN");
      reader.prepare("SELECT count(*) FROM deltas").get();
      store.purge(held([session("s1", 19)]));
      expect(() => store.compact()).toThrow();
    } finally {
      reader.exec("ROLLBACK");
      reader.close();
      store.close();
    }
  });
});

describe("fillWithin", () => {
  const items = ["s1", "s2"].map((sessionId) => ({
    transcriptPath: FIXTURE,
    stretch: { sessionId, from: null, to: pos(29) },
  }));

  /** A writer whose `keep` answers from `results` in turn and counts its calls; every other method throws. */
  function stub(results: ("written" | "missed" | "off")[]) {
    const calls = { keep: 0 };
    const store = {
      keep: () => results[calls.keep++],
      mark: () => {
        throw new Error("unexpected mark");
      },
      markAhead: () => {
        throw new Error("unexpected markAhead");
      },
    } as unknown as TextWriter;
    return { store, calls };
  }

  test("a missed write fails the run, which goes on", () => {
    const { store, calls } = stub(["missed", "written"]);
    const errors: unknown[][] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void errors.push(args);
    try {
      expect(fillWithin(store, items, 30_000)).toBe(false);
    } finally {
      console.error = original;
    }
    expect(calls.keep).toBe(2);
    expect(errors).toEqual([["crank-mem: session text skipped (s1: coverage moved)"]]);
  });

  test("an off write stops the run without failing it", () => {
    const { store, calls } = stub(["off"]);
    expect(fillWithin(store, items, 30_000)).toBe(true);
    expect(calls.keep).toBe(1);
  });
});
