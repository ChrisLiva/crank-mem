import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  REPO_ROOT,
  childEnv,
  committedProject,
  git,
  gitCommit,
  gitCommitAt,
  tempDir,
} from "./helpers.ts";

const PROBE = path.join(REPO_ROOT, "tests/fixtures/git-changes-probe.ts");

function probe(
  root: string,
  args: string[],
  env: Record<string, string> = {},
): { answers: unknown[]; elapsedMs: number } {
  const res = spawnSync(process.execPath, [PROBE, root, ...args], {
    encoding: "utf-8",
    timeout: 20_000,
    env: childEnv(env),
  });
  expect(res.status).toBe(0);
  return JSON.parse(res.stdout);
}

/** A git on PATH that logs each call's arguments, sleeps `diffSleep` seconds on a diff, then runs the real git. */
function loggingGit(diffSleep: number): { bin: string; PATH: string; calls(): string[] } {
  const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf-8" }).stdout.trim();
  const bin = tempDir("crank-log-git-");
  const log = path.join(bin, "calls");
  fs.writeFileSync(
    path.join(bin, "git"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\ncase "$*" in *" diff "*) sleep ${diffSleep};; esac\nexec '${real}' "$@"\n`,
    { mode: 0o755 },
  );
  return {
    bin,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    calls: () =>
      fs.existsSync(log) ? fs.readFileSync(log, "utf-8").split("\n").filter(Boolean) : [],
  };
}

function changes(root: string, ...shas: string[]): unknown[] {
  return probe(root, ["changes", ...shas]).answers;
}

describe("git changes", () => {
  test("changes since a commit cover committed, uncommitted and renamed files, and an unknown or invalid commit reads as such", () => {
    const hostile = "dir/é tab\tname.ts";
    const root = committedProject({
      "a.ts": "a\n",
      "b.ts": "b\n",
      "gone.ts": "g\n",
      "mv.ts": "m\nm\nm\nm\n",
      [hostile]: "h\n",
    });
    const base = git(root, "rev-parse", "HEAD").trim();

    // Nothing changed yet: the empty case.
    expect(changes(root, base)).toEqual([{}]);

    fs.writeFileSync(path.join(root, "a.ts"), "a2\n");
    gitCommit(root, "second");
    fs.writeFileSync(path.join(root, "b.ts"), "b2\n");
    fs.writeFileSync(path.join(root, hostile), "h2\n");
    fs.rmSync(path.join(root, "gone.ts"));
    fs.writeFileSync(path.join(root, "untracked.ts"), "u\n");
    git(root, "mv", "mv.ts", "moved.ts");

    expect(changes(root, base)).toEqual([
      {
        "a.ts": { kind: "modified" },
        "b.ts": { kind: "modified" },
        "gone.ts": { kind: "modified" },
        "mv.ts": { kind: "moved", to: "moved.ts" },
        [hostile]: { kind: "modified" },
      },
    ]);

    const unknown = "0".repeat(40);
    expect(changes(root, unknown, "abcdef1")).toEqual(["unknown", "unknown"]);

    // Anything that is not a commit name never reaches git, so `--output=x` writes nothing.
    expect(changes(root, "--output=x", "HEAD", "main", "zz")).toEqual([null, null, null, null]);
    expect(fs.existsSync(path.join(root, "x"))).toBe(false);
  }, 30_000);

  test("a slow git leaves the run inside its shared budget and later commits unanswered", () => {
    const root = committedProject({ "a.ts": "a\n" });
    const first = git(root, "rev-parse", "HEAD").trim();
    fs.writeFileSync(path.join(root, "a.ts"), "a2\n");
    gitCommit(root, "second");
    const second = git(root, "rev-parse", "HEAD").trim();
    const bin = tempDir("crank-fake-git-");
    fs.writeFileSync(path.join(bin, "git"), "#!/bin/sh\nexec sleep 1\n", { mode: 0o755 });

    const started = Date.now();
    const slow = probe(root, ["changes", first, second], {
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    });
    expect(Date.now() - started).toBeLessThan(800);
    expect(slow.answers).toEqual([null, null]);

    // The same two commits against real git, in a fresh budget, are answered.
    expect(changes(root, first, second)).toEqual([{ "a.ts": { kind: "modified" } }, {}]);
  }, 30_000);

  test("a budget with a long per-call limit waits for a diff slower than a hook's", () => {
    const root = committedProject({ "a.ts": "a\n" });
    const first = git(root, "rev-parse", "HEAD").trim();
    fs.writeFileSync(path.join(root, "a.ts"), "a2\n");
    const g = loggingGit(1);
    const res = probe(root, ["changes", first], { PATH: g.PATH, PROBE_CALL_MS: "30000" });
    expect(res.answers).toEqual([{ "a.ts": { kind: "modified" } }]);
  }, 30_000);

  test("the first git call that cannot finish ends the budget's git use", () => {
    const root = committedProject({ "a.ts": "a\n" });
    const first = git(root, "rev-parse", "HEAD").trim();
    fs.writeFileSync(path.join(root, "a.ts"), "a2\n");
    gitCommit(root, "second");
    const second = git(root, "rev-parse", "HEAD").trim();
    const g = loggingGit(2);
    const res = probe(root, ["changes", first, second, first], {
      PATH: g.PATH,
      PROBE_CALL_MS: "300",
    });
    expect(res.answers).toEqual([null, null, null]);
    expect(g.calls().filter((c) => c.includes(" diff ")).length).toBe(1);
  }, 30_000);

  test("at most eight distinct commits are asked about in one budget", () => {
    const root = committedProject({ "a.ts": "a\n" });
    const shas = [git(root, "rev-parse", "HEAD").trim()];
    for (let i = 0; i < 9; i++) {
      fs.writeFileSync(path.join(root, "a.ts"), `a${i}\n`);
      gitCommit(root, `c${i}`);
      shas.push(git(root, "rev-parse", "HEAD").trim());
    }
    // A repeat of an answered commit costs nothing.
    const answers = changes(root, ...shas.slice(0, 9), shas[0]!);
    expect(answers.slice(0, 8).every((a) => a !== null)).toBe(true);
    expect(answers[8]).toBeNull();
    expect(answers[9]).not.toBeNull();
  }, 30_000);

  test("the commit at or before a time is the newest first-parent commit then", () => {
    const root = committedProject({ "a.ts": "a\n" });
    fs.writeFileSync(path.join(root, "a.ts"), "a2\n");
    gitCommitAt(root, "second", "2026-01-02T00:00:00Z");
    const second = git(root, "rev-parse", "HEAD").trim();
    // A side branch's commit, newer than `second` and merged after `third`, is off the first-parent line.
    git(root, "checkout", "-q", "-b", "side");
    fs.writeFileSync(path.join(root, "side.ts"), "s\n");
    gitCommitAt(root, "side", "2026-01-02T18:00:00Z");
    git(root, "checkout", "-q", "main");
    fs.writeFileSync(path.join(root, "a.ts"), "a3\n");
    gitCommitAt(root, "third", "2026-01-03T00:00:00Z");
    git(
      root,
      ...["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"],
      ...["merge", "--no-ff", "-q", "-m", "merge side", "side"],
    );

    const at = (iso: string) => probe(root, ["before", `${Date.parse(iso)}`]).answers[0];
    expect(at("2026-01-02T12:00:00.789Z")).toBe(second);
    expect(at("2026-01-02T20:00:00Z")).toBe(second);
    expect(at("2000-01-01T00:00:00Z")).toBeNull();
  }, 30_000);
});
