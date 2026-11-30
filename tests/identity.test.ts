import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { CRANK_DIR, CONFIG_FILE, defaultConfig, saveConfig } from "../src/hooks/lib/config.ts";
import {
  REPO_ROOT,
  childEnv,
  committedProject,
  git,
  gitCommit,
  gitCommitAt,
  makeCrankHome,
  makeCrankProject,
  makeProject,
  runCli,
  tempDir,
} from "./helpers.ts";

const GIT_IDENTITY = ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"];

/** config.json as parsed from disk. */
function configOf(root: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(root, CRANK_DIR, CONFIG_FILE), "utf-8"));
}

/** The first-parent root commit, read from git itself. */
function rootCommit(root: string): string {
  return git(root, "rev-list", "--max-parents=0", "--first-parent", "HEAD").trim();
}

function upgrade(root: string, env?: Record<string, string>) {
  const run = runCli(root, ["upgrade"], env);
  expect(run.status).toBe(0);
  return run.stdout;
}

describe("project id", () => {
  test("a project's id comes from its first-parent root commit and is written once", () => {
    // A committed project gets its root commit.
    const root = committedProject({ "app.ts": "export const a = 1;\n" });
    const first = rootCommit(root);
    // A merge of an unrelated history keeps the first root.
    git(root, "switch", "-q", "--orphan", "other");
    fs.writeFileSync(path.join(root, "other.txt"), "other\n");
    gitCommit(root, "other root");
    const otherRoot = git(root, "rev-parse", "HEAD").trim();
    git(root, "switch", "-q", "main");
    git(
      root,
      ...GIT_IDENTITY,
      "merge",
      "-q",
      "--allow-unrelated-histories",
      "-m",
      "merge",
      "other",
    );
    expect(git(root, "rev-list", "--max-parents=0", "HEAD").trim().split("\n")).toHaveLength(2);

    expect(configOf(root).id).toBeUndefined();
    const out = upgrade(root);
    expect(configOf(root).id).toBe(first);
    expect(configOf(root).id).not.toBe(otherRoot);
    expect(configOf(root).local_only).toBeUndefined();
    expect(out).not.toContain("project id unavailable");

    // An id edited by hand survives the next upgrade.
    saveConfig(path.join(root, CRANK_DIR), { ...defaultConfig(), id: "hand-edited" });
    expect(upgrade(root)).not.toContain("project id");
    expect(configOf(root).id).toBe("hand-edited");

    // A nested install carries its path under the repo top.
    const nested = path.join(root, "packages", "api");
    fs.mkdirSync(path.join(nested, CRANK_DIR), { recursive: true });
    saveConfig(path.join(nested, CRANK_DIR), defaultConfig());
    upgrade(nested);
    expect(configOf(nested).id).toBe(`${first}:packages/api`);

    // An id that could escape a path is dropped, said so, and replaced by the computed one.
    fs.writeFileSync(
      path.join(root, CRANK_DIR, CONFIG_FILE),
      JSON.stringify({ ...configOf(root), id: "../x" }),
    );
    const dropped = upgrade(root);
    expect(dropped).toContain('  ignored invalid config.json id "../x"');
    expect(configOf(root).id).toBe(first);
    expect(upgrade(root)).not.toContain("ignored invalid");

    // A shallow clone has no usable root.
    const shallowSource = committedProject({ "a.ts": "export const a = 1;\n" });
    fs.writeFileSync(path.join(shallowSource, "b.ts"), "export const b = 1;\n");
    gitCommitAt(shallowSource, "second", "2026-01-02T00:00:00Z");
    const shallow = path.join(tempDir("crank-shallow-"), "clone");
    git(shallowSource, "clone", "-q", "--depth", "1", `file://${shallowSource}`, shallow);
    expect(upgrade(shallow)).toContain("  project id unavailable: shallow clone");
    expect(configOf(shallow).id).toBeUndefined();

    // A repo with no commits has none yet.
    const empty = makeCrankProject();
    git(empty, "init", "-q", "-b", "main");
    expect(upgrade(empty)).toContain("  project id unavailable: no commits yet");
    expect(configOf(empty).id).toBeUndefined();

    // Git failing is told apart from both.
    const failing = committedProject();
    const bin = tempDir("crank-nogit-");
    fs.writeFileSync(path.join(bin, "git"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    expect(upgrade(failing, { PATH: `${bin}:${process.env.PATH}` })).toContain(
      "  project id unavailable: git failed",
    );
    expect(configOf(failing).id).toBeUndefined();

    // Outside any repo, the id is a random UUID marked local only.
    const loose = makeCrankProject();
    expect(upgrade(loose)).not.toContain("project id unavailable");
    expect(configOf(loose).id).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    expect(configOf(loose).local_only).toBe(true);

    // init writes the id too.
    const fresh = makeProject();
    gitCommit(fresh.root, "initial");
    const init = runCli(fresh.root, ["init", "--yes", "--git", "exclude", "--codex", "skip"], {
      CODEX_HOME: fresh.codexHome,
    });
    expect(init.status).toBe(0);
    expect(configOf(fresh.root).id).toBe(rootCommit(fresh.root));
  });
});

describe("user id", () => {
  test("racing first reads of a missing user.json all print the one id that was linked", async () => {
    const base = makeCrankHome();
    const rounds = 40;
    const at = String(Date.now() + 1000);
    const children = Array.from({ length: 8 }, () =>
      Bun.spawn(
        ["bun", path.join(REPO_ROOT, "tests/fixtures/user-id-racer.ts"), base, at, `${rounds}`],
        { env: childEnv(), stdout: "pipe", stderr: "ignore" },
      ),
    );
    const printed = await Promise.all(
      children.map(async (c) => (await new Response(c.stdout).text()).trim().split(",")),
    );
    expect(await Promise.all(children.map((c) => c.exited))).toEqual(Array(8).fill(0));
    for (let k = 0; k < rounds; k++) {
      const home = path.join(base, `${k}`);
      const stored = JSON.parse(fs.readFileSync(path.join(home, "user.json"), "utf8")).id;
      expect(stored).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
      expect(printed.map((ids) => ids[k])).toEqual(Array(8).fill(stored));
      expect(fs.readdirSync(home)).toEqual(["user.json"]);
    }
  });
});
