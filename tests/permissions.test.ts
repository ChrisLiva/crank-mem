import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import {
  closeWritables,
  makeCrankHome,
  makeProject,
  openWritable,
  runCli,
  seedMemory,
  stopDigests,
} from "./helpers.ts";
import { openTextForWrite } from "../src/daemon/text-store.ts";
import { openPreferencesForWrite } from "../src/hooks/lib/preferences-store.ts";

// A home without a stop state lets init and upgrade start a daemon that rewrites .crank/ under the test.
function cli(cwd: string, codexHome: string, crankHome: string, ...args: string[]) {
  stopDigests(crankHome);
  return runCli(cwd, args, { CODEX_HOME: codexHome, CRANK_HOME: crankHome });
}

const modeOf = (p: string) => fs.statSync(p).mode & 0o777;

function installed() {
  const { root: made, codexHome } = makeProject();
  const root = fs.realpathSync(made);
  const home = makeCrankHome();
  return { root, codexHome, home, crankDir: path.join(root, ".crank") };
}

/** An init'd project whose three stores exist; the stores are created by this process, under `home`. */
function withStores() {
  const p = installed();
  expect(cli(p.root, p.codexHome, p.home, "init", "--yes").status).toBe(0);
  seedMemory(p.root, []);
  const text = openTextForWrite(p.root);
  expect(text.status).toBe("open");
  if (text.status === "open") text.store.close();
  const prefs = openPreferencesForWrite(p.home);
  expect(prefs.status).toBe("open");
  if (prefs.status === "open") prefs.store.close();
  return p;
}

describe("owner-only modes", () => {
  test("a daily snapshot is owner-only in a .crank and backups folder left 0755", () => {
    const p = installed();
    seedMemory(p.root, [{ title: "Snapshot mode" }]);
    const dir = path.join(p.crankDir, "backups", "memory");
    fs.mkdirSync(dir, { recursive: true });
    for (const d of [p.crankDir, path.join(p.crankDir, "backups"), dir]) fs.chmodSync(d, 0o755);
    try {
      const snapshot = openWritable(path.join(p.crankDir, "memory.db")).maintain()?.snapshot;
      expect(snapshot).toBeDefined();
      expect(modeOf(snapshot!)).toBe(0o600);
      expect(modeOf(dir)).toBe(0o700);
    } finally {
      closeWritables();
    }
  });

  test("init makes .crank owner-only and tightens a crank home created 0755", () => {
    const p = installed();
    fs.chmodSync(p.home, 0o755);
    expect(cli(p.root, p.codexHome, p.home, "init", "--yes").status).toBe(0);
    expect(modeOf(p.crankDir)).toBe(0o700);
    expect(modeOf(p.home)).toBe(0o700);
  });

  test("init tightens a .crank that already exists 0755", () => {
    const p = installed();
    fs.mkdirSync(p.crankDir, { mode: 0o755 });
    fs.chmodSync(p.crankDir, 0o755);
    expect(cli(p.root, p.codexHome, p.home, "init", "--yes").status).toBe(0);
    expect(modeOf(p.crankDir)).toBe(0o700);
  });

  test("a new memory.db, sessions.db and preferences.db are 0600", () => {
    const p = withStores();
    for (const name of ["memory.db", "sessions.db"])
      for (const suffix of ["", "-wal", "-shm"]) {
        const file = path.join(p.crankDir, name + suffix);
        if (suffix === "" || fs.existsSync(file))
          expect([file, modeOf(file)]).toEqual([file, 0o600]);
      }
    const prefs = path.join(p.home, "preferences.db");
    expect(modeOf(prefs)).toBe(0o600);
    if (fs.existsSync(prefs + "-wal")) expect(modeOf(prefs + "-wal")).toBe(0o600);
  });

  test("upgrade tightens stores and .crank made by an older release", () => {
    const p = withStores();
    fs.chmodSync(p.crankDir, 0o755);
    for (const name of ["memory.db", "sessions.db"])
      fs.chmodSync(path.join(p.crankDir, name), 0o644);
    expect(cli(p.root, p.codexHome, p.home, "upgrade").status).toBe(0);
    expect(modeOf(p.crankDir)).toBe(0o700);
    for (const name of ["memory.db", "sessions.db"])
      expect(modeOf(path.join(p.crankDir, name))).toBe(0o600);
  });
});

describe("restore-memory", () => {
  const asDamaged = (file: string) => fs.writeFileSync(file, "not a database");
  const asMissing = (file: string) => {
    for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(file + suffix, { force: true });
  };

  // A restore creates the store file itself when none stands in the way, so it must create it owner-only too.
  const modes = [
    ["missing", asMissing],
    ["damaged", asDamaged],
  ] as const;
  for (const [state, spoil] of modes) {
    test(`a ${state} memory.db comes back 0600`, () => {
      const p = withStores();
      const source = path.join(p.crankDir, "source.db");
      fs.copyFileSync(path.join(p.crankDir, "memory.db"), source);
      const store = path.join(p.crankDir, "memory.db");
      spoil(store);
      const previous = process.umask(0o022);
      try {
        const run = cli(p.root, p.codexHome, p.home, "restore-memory", source);
        expect([run.status, run.stderr]).toEqual([0, ""]);
      } finally {
        process.umask(previous);
      }
      for (const suffix of ["", "-wal", "-shm"]) {
        const file = store + suffix;
        if (suffix === "" || fs.existsSync(file))
          expect([file, modeOf(file)]).toEqual([file, 0o600]);
      }
    });

    test(`a ${state} preferences.db comes back 0600`, () => {
      const p = withStores();
      const prefs = path.join(p.home, "preferences.db");
      const source = path.join(p.home, "source.db");
      fs.copyFileSync(prefs, source);
      spoil(prefs);
      const previous = process.umask(0o022);
      try {
        const run = cli(p.root, p.codexHome, p.home, "restore-memory", "--user", source);
        expect([run.status, run.stderr]).toEqual([0, ""]);
      } finally {
        process.umask(previous);
      }
      for (const suffix of ["", "-wal", "-shm"]) {
        const file = prefs + suffix;
        if (suffix === "" || fs.existsSync(file))
          expect([file, modeOf(file)]).toEqual([file, 0o600]);
      }
    });
  }
});

describe("commit mode", () => {
  test("upgrade changes nothing git sees in .crank", () => {
    const p = installed();
    expect(cli(p.root, p.codexHome, p.home, "init", "--yes", "--git", "commit").status).toBe(0);
    const status = () =>
      spawnSync("git", ["-C", p.root, "status", "--porcelain", ".crank"], { encoding: "utf-8" })
        .stdout;
    fs.chmodSync(p.crankDir, 0o755);
    const before = status();
    expect(cli(p.root, p.codexHome, p.home, "upgrade").status).toBe(0);
    expect(modeOf(p.crankDir)).toBe(0o700);
    expect(status()).toBe(before);
  });
});
