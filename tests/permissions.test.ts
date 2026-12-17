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
  sharedWorktree,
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

/** `store` and whichever of its -wal and -shm exist are 0600. */
function expectOwnerOnly(store: string): void {
  for (const file of [store, `${store}-wal`, `${store}-shm`])
    if (file === store || fs.existsSync(file)) expect([file, modeOf(file)]).toEqual([file, 0o600]);
}

function installed() {
  const { root: made, codexHome } = makeProject();
  const root = fs.realpathSync(made);
  const home = makeCrankHome();
  return { root, codexHome, home, crankDir: path.join(root, ".crank") };
}

type Stores = ReturnType<typeof installed>;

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
    for (const name of ["memory.db", "sessions.db"]) expectOwnerOnly(path.join(p.crankDir, name));
    expectOwnerOnly(path.join(p.home, "preferences.db"));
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

  test("upgrade in a linked worktree tightens the main checkout's stores it shares", () => {
    const { main, tree, home } = sharedWorktree({ main: true, tree: true }, []);
    seedMemory(main, []);
    const text = openTextForWrite(main);
    expect(text.status).toBe("open");
    if (text.status === "open") text.store.close();
    const shared = path.join(main, ".crank");
    fs.chmodSync(shared, 0o755);
    for (const name of ["memory.db", "sessions.db"]) fs.chmodSync(path.join(shared, name), 0o644);
    // Exclude mode would write .git/info/exclude, which a worktree's .git file cannot hold.
    const treeConfig = path.join(tree, ".crank/config.json");
    const config = JSON.parse(fs.readFileSync(treeConfig, "utf-8"));
    fs.writeFileSync(treeConfig, JSON.stringify({ ...config, git: "ignore" }));
    stopDigests(home);
    const run = runCli(tree, ["upgrade"], { CRANK_HOME: home });
    expect([run.status, run.stderr]).toEqual([0, ""]);
    expect(modeOf(shared)).toBe(0o700);
    for (const name of ["memory.db", "sessions.db"]) expectOwnerOnly(path.join(shared, name));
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
  const stores = [
    ["memory.db", (p: Stores) => path.join(p.crankDir, "memory.db"), []],
    ["preferences.db", (p: Stores) => path.join(p.home, "preferences.db"), ["--user"]],
  ] as const;
  for (const [state, spoil] of modes) {
    for (const [name, storeOf, flags] of stores) {
      test(`a ${state} ${name} comes back 0600`, () => {
        const p = withStores();
        const store = storeOf(p);
        const source = path.join(path.dirname(store), "source.db");
        fs.copyFileSync(store, source);
        spoil(store);
        const previous = process.umask(0o022);
        try {
          const run = cli(p.root, p.codexHome, p.home, "restore-memory", ...flags, source);
          expect([run.status, run.stderr]).toEqual([0, ""]);
        } finally {
          process.umask(previous);
        }
        expectOwnerOnly(store);
      });
    }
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
