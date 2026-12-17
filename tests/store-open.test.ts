import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type * as sqlite from "node:sqlite";
import { failedOpen } from "../src/daemon/text-store.ts";
import {
  openVersioned,
  openVersionedForWrite,
  readVersioned,
  versionOf,
} from "../src/hooks/lib/store-open.ts";
import { cleanup, tempDir } from "./helpers.ts";

afterEach(cleanup);

const mod = () => process.getBuiltinModule("node:sqlite") as typeof sqlite;

function storeFile(): string {
  return path.join(tempDir("crank-store-open-"), "store.db");
}

/** A store file at `user_version` `version`. */
function plant(file: string, version: number, wal = false): void {
  const db = new (mod().DatabaseSync)(file);
  if (wal) db.exec("PRAGMA journal_mode=WAL");
  db.exec(`CREATE TABLE t (n INTEGER); INSERT INTO t VALUES (1); PRAGMA user_version = ${version}`);
  db.close();
}

describe("openVersioned", () => {
  test("an absent file reads missing and is not created", () => {
    const file = storeFile();
    expect(openVersioned(file, { current: 3 }).status).toBe("missing");
    expect(fs.existsSync(file)).toBe(false);
  });

  test("a file at version 0 reads missing", () => {
    const file = storeFile();
    plant(file, 0);
    expect(openVersioned(file, { current: 3 }).status).toBe("missing");
  });

  test("a file below the current version reads older, or opens at or above minVersion", () => {
    const file = storeFile();
    plant(file, 2);
    expect(openVersioned(file, { current: 3 }).status).toBe("older");
    const opened = openVersioned(file, { current: 3, minVersion: 1 });
    expect(opened.status).toBe("open");
    if (opened.status === "open") {
      expect(opened.version).toBe(2);
      opened.db.close();
    }
  });

  test("a file above the current version reads newer", () => {
    const file = storeFile();
    plant(file, 4);
    expect(openVersioned(file, { current: 3 }).status).toBe("newer");
  });

  test("a file that is not a database reads unreadable", () => {
    const file = storeFile();
    fs.writeFileSync(file, "not a database");
    expect(openVersioned(file, { current: 3 }).status).toBe("unreadable");
  });

  test("a closed WAL store with no -shm opens", () => {
    const file = storeFile();
    plant(file, 3, true);
    fs.rmSync(`${file}-shm`, { force: true });
    const opened = openVersioned(file, { current: 3 });
    expect(opened.status).toBe("open");
    if (opened.status === "open") opened.db.close();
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

  test("fn's answer comes back as the value", () => {
    const file = storeFile();
    plant(file, 3);
    expect(
      readVersioned(file, { current: 3 }, (db) => db.prepare("SELECT n FROM t").get()),
    ).toEqual({
      status: "open",
      value: { n: 1 },
    });
  });

  test("fn never runs for a store that does not open", () => {
    let ran = false;
    const read = readVersioned(storeFile(), { current: 3 }, () => (ran = true));
    expect(read.status).toBe("missing");
    expect(ran).toBe(false);
  });
});

describe("openVersionedForWrite", () => {
  test("an absent file in an absent directory is created at version 0 in WAL mode", () => {
    const file = path.join(tempDir("crank-store-open-"), "nested", "deeper", "store.db");
    const opened = openVersionedForWrite(file, { current: 1, busyMs: 100 });
    if (opened.status !== "open") throw new Error(`expected open, got ${opened.status}`);
    try {
      expect(opened.version).toBe(0);
      expect(opened.db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    } finally {
      opened.db.close();
    }
  });

  test("a file above the current version reads newer", () => {
    const file = storeFile();
    plant(file, 4);
    expect(openVersionedForWrite(file, { current: 3, busyMs: 100 }).status).toBe("newer");
  });

  test("a new file whose creation another connection blocks fails busy", () => {
    const file = storeFile();
    const holder = new (mod().DatabaseSync)(file);
    holder.exec("BEGIN IMMEDIATE");
    try {
      const started = Date.now();
      const opened = openVersionedForWrite(file, { current: 1, busyMs: 100 });
      expect(Date.now() - started).toBeLessThan(2_000);
      if (opened.status !== "failed") throw new Error(`expected failed, got ${opened.status}`);
      expect(failedOpen(opened.error)).toBe("busy");
    } finally {
      holder.exec("ROLLBACK");
      holder.close();
    }
  });

  test("a file that is not a database fails damaged and keeps its bytes", () => {
    const file = storeFile();
    fs.writeFileSync(file, "not a database");
    const opened = openVersionedForWrite(file, { current: 1, busyMs: 100 });
    if (opened.status !== "failed") throw new Error(`expected failed, got ${opened.status}`);
    expect(failedOpen(opened.error)).toBe("damaged");
    expect(fs.readFileSync(file, "utf8")).toBe("not a database");
  });

  test("a new file is created owner-only", () => {
    const file = path.join(tempDir("crank-store-open-"), "fresh", "store.db");
    const opened = openVersionedForWrite(file, { current: 1, busyMs: 100 });
    if (opened.status === "open") opened.db.close();
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
  });
});

describe("versionOf", () => {
  test("an absent file reads null and is not created", () => {
    const file = storeFile();
    expect(versionOf(file)).toBeNull();
    expect(fs.existsSync(file)).toBe(false);
  });

  test("a file reads its user_version", () => {
    const file = storeFile();
    plant(file, 3);
    expect(versionOf(file)).toBe(3);
  });
});
