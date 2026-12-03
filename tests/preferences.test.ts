import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  cleanup,
  localDate,
  makeCrankHome,
  plantPreferences,
  runCli,
  seedBullets,
  seedMemory,
  seedPreferences,
  ZONES,
} from "./helpers.ts";
import { initedCopy } from "./release-fixtures.ts";
import { claudeCli, usageLines } from "./fixtures/usage-lines.ts";
import { projectName } from "../src/hooks/lib/owner.ts";
import { preferencesPath } from "../src/hooks/lib/preferences-store.ts";

afterEach(cleanup);

const NO_BULLET = "crank-mem: no bullet found.\n";

describe("get prints preferences", () => {
  test("a preference prints its header in the local zone and its checked date, as u1 or #u1", () => {
    const root = initedCopy();
    const home = makeCrankHome();
    expect(seedPreferences(home, [{ text: "Prefers tabs", checkedDate: "2026-01-02" }])).toEqual([
      1,
    ]);
    expect(fs.existsSync(path.join(home, "preferences.db"))).toBe(true);
    for (const TZ of ZONES) {
      const expected = `#u1 ${localDate(0, TZ)} preference Prefers tabs\nchecked: 2026-01-02\n`;
      const run = runCli(root, ["get", "u1"], { CRANK_HOME: home, TZ });
      expect(run).toMatchObject({ status: 0, stdout: expected });
      expect(runCli(root, ["get", "#u1"], { CRANK_HOME: home, TZ }).stdout).toBe(expected);
    }
  });

  test("a store that is missing, not a database or newer prints nothing found", () => {
    const root = initedCopy();
    const home = makeCrankHome();
    const missing = runCli(root, ["get", "u1"], { CRANK_HOME: home });
    expect(missing).toMatchObject({ status: 1, stdout: "", stderr: NO_BULLET });
    fs.writeFileSync(preferencesPath(home), "xyz");
    const garbage = runCli(root, ["get", "u1"], { CRANK_HOME: home });
    expect(garbage).toMatchObject({ status: 1, stdout: "", stderr: NO_BULLET });
    fs.rmSync(preferencesPath(home));
    plantPreferences(home, "newer");
    const newer = runCli(root, ["get", "u1"], { CRANK_HOME: home });
    expect(newer).toMatchObject({ status: 1, stdout: "", stderr: NO_BULLET });
  });

  test("an empty store file reads as missing, and a later seed opens it", () => {
    const root = initedCopy();
    const home = makeCrankHome();
    fs.writeFileSync(preferencesPath(home), "");
    expect(runCli(root, ["get", "u1"], { CRANK_HOME: home }).stderr).toBe(NO_BULLET);
    expect(seedPreferences(home, [{ text: "Prefers tabs" }, { text: "prefers  TABS" }])).toEqual([
      1,
    ]);
    expect(runCli(root, ["get", "u1"], { CRANK_HOME: home }).stdout).toMatch(
      /^#u1 \S+ preference Prefers tabs\n/,
    );
  });

  test("a second seed into an existing store adds a new id, and get prints both", () => {
    const root = initedCopy();
    const home = makeCrankHome();
    expect(seedPreferences(home, [{ text: "Prefers tabs" }])).toEqual([1]);
    expect(seedPreferences(home, [{ text: "Prefers dark mode" }])).toEqual([2]);
    const run = runCli(root, ["get", "u1", "u2"], { CRANK_HOME: home });
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(/^#u1 .* Prefers tabs\n.*\n\n#u2 .* Prefers dark mode\n/s);
  });

  test("u handles mix with observation handles, the preferences block first when named first", () => {
    const root = initedCopy();
    const home = makeCrankHome();
    seedMemory(root, [{ title: "Gizmo today" }]);
    seedPreferences(home, [{ text: "Prefers tabs" }]);
    const blocks = (args: string[]) =>
      runCli(root, ["get", ...args], { CRANK_HOME: home })
        .stdout.trimEnd()
        .split("\n\n")
        .map((b) => b.split(" ")[0]);
    expect(blocks(["u1", "1"])).toEqual(["#u1", "#1"]);
    expect(blocks(["1", "u1"])).toEqual(["#1", "#u1"]);
    expect(blocks(["u1", "u9"])).toEqual(["#u1"]);
  });

  test("get records observation ids only, whatever preference handles it names", () => {
    const root = initedCopy();
    const home = makeCrankHome();
    seedMemory(root, [{ title: "Gizmo today" }]);
    seedPreferences(home, [{ text: "Prefers tabs" }]);
    expect(claudeCli(root, ["get", "u1", "1"], { CRANK_HOME: home }).status).toBe(0);
    expect(usageLines(root)).toEqual([
      expect.objectContaining({ channel: "get", requested: [1], found: [1] }),
    ]);
  });
});

describe("search returns preferences", () => {
  function scene() {
    const root = initedCopy();
    const home = makeCrankHome();
    seedBullets(root, [{ kind: "memory", text: "Tabs are four wide" }]);
    seedPreferences(home, [{ text: "Prefers tabs over spaces" }]);
    const search = (args: string[] = [], env: Record<string, string> = {}) =>
      runCli(root, ["search", "tabs", ...args], { CRANK_HOME: home, ...env });
    return { root, home, search };
  }
  const PREFERENCE = /^#u1 \S+ preference Prefers tabs over spaces$/;
  const lines = (stdout: string) => stdout.trimEnd().split("\n");

  test("a preference ranks after a project bullet at an equal score", () => {
    const { search } = scene();
    const [bullet, preference, ...rest] = lines(search().stdout);
    expect(bullet).toMatch(/^#b1 \S+ memory Tabs are four wide$/);
    expect(preference).toMatch(PREFERENCE);
    expect(rest).toEqual([]);
  });

  test("--limit cuts the preference when the project bullet fills it", () => {
    const { search } = scene();
    expect(lines(search(["--limit", "1"]).stdout)).toEqual([expect.stringMatching(/^#b1 /)]);
  });

  test("--type preference prints only preferences, and a project bullet type none", () => {
    const { search } = scene();
    expect(lines(search(["--type", "preference"]).stdout)).toEqual([
      expect.stringMatching(PREFERENCE),
    ]);
    expect(lines(search(["--type", "memory"]).stdout)).toEqual([expect.stringMatching(/^#b1 /)]);
    expect(search(["--type", "convention"]).stdout).toBe("");
    expect(search(["--type", "discovery"]).stdout).toBe("");
  });

  test("--file, --stale and a --since after the preference return no preference", () => {
    const { root, search } = scene();
    expect(search(["--stale"]).stdout).toBe("");
    expect(search(["--file", path.join(root, "package.json")]).stdout).not.toMatch(/#u1/);
    for (const TZ of ZONES) {
      expect(search(["--since", localDate(1, TZ)], { TZ }).stdout).toBe("");
      expect(search(["--since", localDate(0, TZ)], { TZ }).stdout).toMatch(/#u1/);
    }
  });

  test("--project adds the preferences once, whichever store it names", () => {
    const { root, search } = scene();
    const named = search(["--project", projectName(root)]);
    expect(lines(named.stdout).filter((l) => PREFERENCE.test(l))).toHaveLength(1);
  });

  test("a store that does not open adds no hit and no error", () => {
    const { home, search } = scene();
    fs.writeFileSync(preferencesPath(home), "xyz");
    const run = search();
    expect(lines(run.stdout)).toEqual([expect.stringMatching(/^#b1 /)]);
    expect(run.stderr.replace(/crank-mem: keyword search only[^\n]*\n/, "")).toBe("");
  });

  test("a preference hit writes no usage line under the crank home", () => {
    const { root, home } = scene();
    expect(
      claudeCli(root, ["search", "tabs", "--type", "preference"], { CRANK_HOME: home }).status,
    ).toBe(0);
    expect(fs.existsSync(path.join(home, ".crank"))).toBe(false);
    expect(usageLines(root)).toEqual([expect.objectContaining({ channel: "search", ids: [] })]);
  });
});
