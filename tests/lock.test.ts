import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { stealIfBody, withLock } from "../src/hooks/lib/lock.ts";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "crank-lock-"));
}

const LOCK = "test.lock";

describe("withLock", () => {
  test("runs fn and releases, on return and on throw", () => {
    const dir = tmpDir();
    const result = withLock(dir, 1000, () => 42, LOCK);
    expect(result).toBe(42);
    expect(fs.existsSync(path.join(dir, LOCK))).toBe(false);
    expect(() =>
      withLock(
        dir,
        1000,
        () => {
          throw new Error("boom");
        },
        LOCK,
      ),
    ).toThrow("boom");
    expect(fs.existsSync(path.join(dir, LOCK))).toBe(false);
  });

  test("a lock file it cannot create throws that error at once instead of waiting out the budget", () => {
    const dir = path.join(tmpDir(), "missing");
    let ran = false;
    const start = Date.now();
    expect(() => withLock(dir, 2000, () => (ran = true), LOCK)).toThrow(/ENOENT/);
    expect(Date.now() - start).toBeLessThan(1000);
    expect(ran).toBe(false);
  });

  test("contention: returns null when a live process holds the lock", () => {
    const dir = tmpDir();
    // A live pid (this process) with a fresh timestamp — not stealable.
    fs.writeFileSync(
      path.join(dir, LOCK),
      JSON.stringify({ pid: process.pid, hostname: os.hostname(), acquiredAt: Date.now() }),
    );
    const start = Date.now();
    const result = withLock(dir, 200, () => 42, LOCK);
    expect(result).toBeNull();
    expect(Date.now() - start).toBeGreaterThanOrEqual(200);
  });

  test("steals a stale lock (old timestamp)", () => {
    // Another host's lock past 10 s, and a live pid past the 10-minute pid-reuse guard.
    for (const body of [
      { pid: 99999999, hostname: "elsewhere", acquiredAt: Date.now() - 60_000 },
      { pid: process.pid, hostname: os.hostname(), acquiredAt: Date.now() - 11 * 60_000 },
    ]) {
      const dir = tmpDir();
      fs.writeFileSync(path.join(dir, LOCK), JSON.stringify(body));
      expect(withLock(dir, 2000, () => "stolen", LOCK)).toBe("stolen");
    }
  });

  test("a live owner past 10 s keeps the lock", () => {
    const dir = tmpDir();
    fs.writeFileSync(
      path.join(dir, LOCK),
      JSON.stringify({
        pid: process.pid,
        hostname: os.hostname(),
        acquiredAt: Date.now() - 60_000,
      }),
    );
    expect(withLock(dir, 200, () => 42, LOCK)).toBeNull();
  });

  test("releasing does not remove a lock another process took", () => {
    const dir = tmpDir();
    const lockPath = path.join(dir, LOCK);
    const other = JSON.stringify({ pid: 99999998, hostname: "elsewhere", acquiredAt: Date.now() });
    withLock(dir, 1000, () => fs.writeFileSync(lockPath, other), LOCK);
    expect(fs.readFileSync(lockPath, "utf-8")).toBe(other);
  });

  test("steals a dead-pid lock", () => {
    const dir = tmpDir();
    // An unlikely-live pid.
    fs.writeFileSync(
      path.join(dir, LOCK),
      JSON.stringify({ pid: 99999999, hostname: os.hostname(), acquiredAt: Date.now() }),
    );
    expect(withLock(dir, 2000, () => "stolen", LOCK)).toBe("stolen");
  });

  test("steals a corrupt old lock file", () => {
    const dir = tmpDir();
    const lockPath = path.join(dir, LOCK);
    fs.writeFileSync(lockPath, "garbage{{{");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, old, old);
    expect(withLock(dir, 2000, () => "stolen", LOCK)).toBe("stolen");
  });

  test("stealIfBody keeps a lock whose body is not the one seen, and removes one that is", () => {
    const dir = tmpDir();
    const lockPath = path.join(dir, LOCK);
    fs.writeFileSync(lockPath, String(process.ppid));
    stealIfBody(lockPath, "999999");
    expect(fs.readFileSync(lockPath, "utf-8")).toBe(String(process.ppid));
    expect(fs.readdirSync(dir)).toEqual([LOCK]);
    fs.writeFileSync(lockPath, "999999");
    stealIfBody(lockPath, "999999");
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});
