import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type * as sqlite from "node:sqlite";
import { openTextForWrite, type TextWriter } from "../src/daemon/text-store.ts";
import type { Position } from "../src/hooks/lib/memory.ts";
import { cleanup, readSessionText, tempDir } from "./helpers.ts";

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
