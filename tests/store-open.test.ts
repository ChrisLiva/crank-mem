import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type * as sqlite from "node:sqlite";
import {
  openVersioned,
  openVersionedForWrite,
  readVersioned,
} from "../src/hooks/lib/store-open.ts";
import { cleanup, tempDir } from "./helpers.ts";

afterEach(cleanup);

const mod = () => process.getBuiltinModule("node:sqlite") as typeof sqlite;

function storeFile(): string {
  return path.join(tempDir("crank-store-open-"), "store.db");
}

/** A store file at `user_version` `version`. */
function plant(file: string, version: number): void {
  const db = new (mod().DatabaseSync)(file);
  db.exec(`CREATE TABLE t (n INTEGER); INSERT INTO t VALUES (1); PRAGMA user_version = ${version}`);
  db.close();
}

describe("openVersioned", () => {
  test("a file below the current version opens when it is at or above minVersion", () => {
    const file = storeFile();
    plant(file, 2);
    const opened = openVersioned(file, { current: 3, minVersion: 1 });
    expect(opened.status).toBe("open");
    if (opened.status === "open") {
      expect(opened.version).toBe(2);
      opened.db.close();
    }
  });

  test("an open store refuses a write", () => {
    const file = storeFile();
    plant(file, 3);
    const opened = openVersioned(file, { current: 3 });
    if (opened.status !== "open") throw new Error(`expected open, got ${opened.status}`);
    try {
      expect(() => opened.db.exec("INSERT INTO t VALUES (2)")).toThrow();
    } finally {
      opened.db.close();
    }
  });
});

describe("readVersioned", () => {
  test("a SQLite error from fn reads unreadable, and any other error is rethrown", () => {
    const file = storeFile();
    plant(file, 3);
    const failed = readVersioned(file, { current: 3 }, (db) =>
      db.prepare("SELECT * FROM nope").all(),
    );
    expect(failed.status).toBe("unreadable");
    expect(() =>
      readVersioned(file, { current: 3 }, () => {
        throw new Error("bug");
      }),
    ).toThrow("bug");
  });
});

describe("openVersionedForWrite", () => {
  test("an absent file in an absent directory is created owner-only at version 0 in WAL mode", () => {
    const file = path.join(tempDir("crank-store-open-"), "nested", "deeper", "store.db");
    const opened = openVersionedForWrite(file, { current: 1, busyMs: 100 });
    if (opened.status !== "open") throw new Error(`expected open, got ${opened.status}`);
    try {
      expect(opened.version).toBe(0);
      expect(opened.db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    } finally {
      opened.db.close();
    }
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
  });
});
