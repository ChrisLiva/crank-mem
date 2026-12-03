import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { claudePostRead, claudeSessionStart } from "./fixtures/payloads.ts";
import { CRANK_DIR, loadConfig, saveConfig } from "../src/hooks/lib/config.ts";
import type { Digest } from "../src/daemon/digest-prompt.ts";
import { okStream, okStreamOf } from "./fixtures/claude-scenarios.ts";
import { SAMPLE_DIGEST } from "./fixtures/digest-output.ts";
import {
  digestProject,
  git,
  gitCommit,
  hookContext,
  registerClone,
  runCli,
  runHook,
  secondClone,
  seedBullets,
  seedMemory,
  seedPreferences,
  stopDigests,
} from "./helpers.ts";
import { journey, search } from "./fake-claude.ts";
import { workspace } from "./workspace.ts";

const CITED = "payments-api/src/a.ts";

const digestWith = (title: string, extra: Partial<Digest> = {}): Digest => ({
  ...SAMPLE_DIGEST,
  observations: [{ ...SAMPLE_DIGEST.observations[0]!, title, narrative: `${title}, in words.` }],
  ...extra,
});

const projectIdOf = (root: string) =>
  git(root, "rev-list", "--max-parents=0", "--first-parent", "HEAD").trim();

describe("durable memory anchors, stage 1", () => {
  test("stage 1: a second clone keeps its recall and citations after a project is renamed", () => {
    const ws = workspace();
    gitCommit(ws.storefront, "init");
    const payId = projectIdOf(ws.payments);
    for (const root of [ws.storefront, ws.payments]) {
      const crankDir = path.join(root, CRANK_DIR);
      saveConfig(crankDir, { ...loadConfig(crankDir), id: projectIdOf(root) });
      gitCommit(root, "record the project id");
    }

    // Cross-project memory: storefront's row refs payments-api's file, and its store links the project.
    const [frontId] = seedMemory(
      ws.storefront,
      [
        {
          title: "Cart calls the ledger",
          filesRead: ["src/a.ts"],
          refs: [{ project: "payments-api", projectId: payId, path: "src/a.ts", kind: "read" }],
        },
      ],
      { links: [{ name: "payments-api", id: payId }] },
    );
    const [payFactId] = seedMemory(ws.payments, [
      { title: "Ledger fact", filesRead: ["src/a.ts"] },
    ]);

    // A consolidation run in the first home writes the links line, as a user's own run would.
    const bullet = `**Pay**: see \`${CITED}\`.`;
    const first = journey(
      ws.storefront,
      [
        {
          lines: okStream(
            digestWith("First home note", {
              proposals: [{ kind: "memory", bullet, project: "storefront" }],
            }),
          ),
        },
        {
          lines: okStreamOf({
            edits: [{ op: "add", heading: "Memory", bullet, proposal: 1 }],
            proposals: [{ id: 1, verdict: "accepted", reason: "the code holds it" }],
            stale: [],
          }),
        },
      ],
      { home: ws.home },
    );
    expect(first.job.status).toBe(0);
    expect(fs.readFileSync(path.join(ws.storefront, ".crank/cerebrum.md"), "utf8")).toContain(
      `<!-- links: payments-api=${payId} -->`,
    );

    // The second machine: both projects cloned into one home; payments-api's folder and name change.
    const front = secondClone(ws.storefront);
    const pay = secondClone(ws.payments, { home: front.home });
    const renamed = path.join(path.dirname(pay.root), "ledger-service");
    fs.renameSync(pay.root, renamed);
    const payCrank = path.join(renamed, CRANK_DIR);
    saveConfig(payCrank, { ...loadConfig(payCrank), name: "billing" });
    registerClone(renamed, front.home);
    // The clone's upgrade moved cerebrum.md into the store, and the citation check still reads the links line from the file.
    fs.writeFileSync(
      path.join(front.root, ".crank/cerebrum.md"),
      `<!-- links: payments-api=${payId} -->\n`,
    );
    // Session start reads the bullet from the store; the consolidation above still wrote it to the file.
    seedBullets(front.root, [{ kind: "memory", text: bullet }]);
    const env = { CRANK_HOME: front.home, CLAUDECODE: "" };

    const read = runHook(
      "src/hooks/post-read.ts",
      JSON.stringify(
        claudePostRead(
          front.root,
          path.join(front.root, "src/a.ts"),
          "/u/.claude/projects/-sf/9a000001.jsonl",
        ),
      ),
      front.root,
      { CRANK_HOME: front.home },
    );
    const ctx = hookContext(read);
    expect(ctx).toContain(`#${frontId} `);
    expect(ctx).toContain(
      `History of billing/src/a.ts, paired with src/a.ts:\nbilling#${payFactId} `,
    );
    expect(ctx).not.toContain("payments-api#");

    const found = runCli(front.root, ["search", "ledger"], env);
    expect(found.status).toBe(0);
    const handles = [...found.stdout.matchAll(/^(\S*#\d+) /gm)].map((m) => m[1]!);
    expect(handles).toContain(`billing#${payFactId}`);
    expect(found.stdout).not.toContain("payments-api#");
    for (const handle of handles) {
      const got = runCli(front.root, ["get", handle], env);
      expect(got.status).toBe(0);
      expect(got.stdout).toMatch(/Ledger fact|Cart calls the ledger/);
    }

    const start = () =>
      hookContext(
        runHook(
          "src/hooks/session-start.ts",
          JSON.stringify(claudeSessionStart(front.root)),
          front.root,
          {
            CRANK_HOME: front.home,
          },
        ),
      );
    const resolved = start();
    expect(resolved).toContain(`\`${CITED}\``);
    expect(resolved).not.toContain("[cited file");
    fs.rmSync(path.join(renamed, "src/a.ts"));
    expect(start()).toContain(`[cited file missing: ${CITED}]`);

    // A digest in the second home stamps its user; the first home reads it as another user.
    const second = journey(front.root, [{ lines: okStream(digestWith("Second home note")) }], {
      home: front.home,
      stem: "s2",
    });
    expect(second.job.status).toBe(0);
    const id = /^#(\d+) /m.exec(search(front.root, "Second home note", front.home))?.[1];
    expect(id).toBeDefined();
    const mine = runCli(front.root, ["get", id!], { CRANK_HOME: front.home });
    expect(mine.stdout).toMatch(/\nby you\n/);
    const userId = JSON.parse(fs.readFileSync(path.join(front.home, "user.json"), "utf8")).id;
    const theirs = runCli(front.root, ["get", id!], { CRANK_HOME: ws.home });
    expect(theirs.stdout).toContain(`\nby user ${userId.slice(0, 8)}\n`);
  }, 30_000);
});

describe("durable memory anchors, stage 2", () => {
  test("stage 2: a second clone reads no citation as modified, follows a rename, and tolerates an anchor it lacks", () => {
    const body = Array.from({ length: 12 }, (_, i) => `export const line${i} = ${i};\n`).join("");
    const root = digestProject();
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src/a.ts"), body);
    git(root, "init", "-q", "-b", "main");
    const keepCrankOut = (dir: string) =>
      fs.appendFileSync(path.join(dir, ".git/info/exclude"), ".crank/\n");
    keepCrankOut(root);
    gitCommit(root, "initial");
    const anchor = git(root, "rev-parse", "HEAD").trim();

    // A digest of a session on that commit, then a consolidation that adds a bullet citing its file.
    const bullet = "**Ledger**: `src/a.ts` holds the ledger.";
    const observed = digestWith("Ledger observed", {
      proposals: [{ kind: "memory", bullet, project: path.basename(root) }],
    });
    observed.observations[0]!.files_read = ["src/a.ts"];
    observed.observations[0]!.files_modified = [];
    const first = journey(
      root,
      [
        { lines: okStream(observed) },
        {
          lines: okStreamOf({
            edits: [{ op: "add", heading: "Memory", bullet, proposal: 1 }],
            proposals: [{ id: 1, verdict: "accepted", reason: "the code holds it" }],
            stale: [],
          }),
        },
      ],
      { hooks: true },
    );
    expect(first.job.status).toBe(0);
    const cerebrum = fs.readFileSync(path.join(root, ".crank/cerebrum.md"), "utf8");
    const stamp = /holds the ledger\. \((\d{4}-\d\d-\d\d) @([0-9a-f]{12})\)/.exec(cerebrum);
    expect(stamp?.[2]).toBe(anchor.slice(0, 12));

    // Another commit, so a depth-1 clone's boundary lies after the bullet's anchor.
    fs.writeFileSync(path.join(root, "src/other.ts"), "export const other = 1;\n");
    gitCommit(root, "add other");

    const start = (dir: string, home: string) =>
      runHook("src/hooks/session-start.ts", JSON.stringify(claudeSessionStart(dir)), dir, {
        CRANK_HOME: home,
      });
    let sessions = 0;
    const reading = (dir: string, home: string, rel: string) =>
      hookContext(
        runHook(
          "src/hooks/post-read.ts",
          JSON.stringify(
            claudePostRead(
              dir,
              path.join(dir, rel),
              `/u/.claude/projects/-sf/9a00000${++sessions}.jsonl`,
            ),
          ),
          dir,
          { CRANK_HOME: home },
        ),
      );
    /** A commit, then one hook run to write the churn head, then the graph job that fills the renames from it. */
    const renameAndFill = (clone: { root: string; home: string }) => {
      git(clone.root, "mv", "src/a.ts", "src/b.ts");
      gitCommit(clone.root, "rename a to b");
      expect(start(clone.root, clone.home).status).toBe(0);
      const job = runCli(clone.root, ["graph-job", clone.root], { CRANK_HOME: clone.home });
      expect(job.status).toBe(0);
    };
    const cleanClone = (opts: { shallow?: boolean } = {}) => {
      const made = secondClone(root, opts);
      stopDigests(made.home);
      fs.appendFileSync(path.join(made.root, ".git/info/exclude"), ".crank/\n");
      // The consolidation above wrote the bullet to the first project's file; the clone reads its own store.
      seedBullets(made.root, [
        { kind: "memory", text: bullet, checkedDate: stamp![1]!, checkedSha: stamp![2]! },
      ]);
      return made;
    };

    // A fresh clone: every file is newer than the note, and no citation reads modified.
    const clone = cleanClone();
    const fresh = start(clone.root, clone.home);
    expect(hookContext(fresh)).toContain("`src/a.ts`");
    expect(hookContext(fresh)).not.toContain("[cited file");

    // An uncommitted edit of the cited file reads modified; undoing it clears the tag.
    fs.appendFileSync(path.join(clone.root, "src/a.ts"), "export const edited = 1;\n");
    expect(hookContext(start(clone.root, clone.home))).toContain(
      "[cited file modified since this note; check: src/a.ts]",
    );
    git(clone.root, "checkout", "--", "src/a.ts");
    expect(hookContext(start(clone.root, clone.home))).not.toContain("[cited file");

    // A rename and a commit: the new path shows the old path's history, and the bullet reads moved.
    renameAndFill(clone);
    expect(reading(clone.root, clone.home, "src/b.ts")).toMatch(
      /^History of src\/b\.ts .*\n#\d+ \S+ bugfix Ledger observed/,
    );
    expect(hookContext(start(clone.root, clone.home))).toContain(
      `holds the ledger. (${stamp![1]} @${stamp![2]}) [cited file moved: src/b.ts]`,
    );

    // A bullet a consolidation stamped at the rename commit and citing the new path reads modified
    // once the file has an uncommitted edit.
    const renamed = git(clone.root, "rev-parse", "HEAD").trim().slice(0, 12);
    fs.appendFileSync(
      path.join(clone.root, ".crank/cerebrum.md"),
      `- **Ledger moved**: \`src/b.ts\` now holds it. (2026-11-30 @${renamed})\n`,
    );
    seedBullets(clone.root, [
      {
        kind: "memory",
        text: "**Ledger moved**: `src/b.ts` now holds it.",
        checkedDate: "2026-11-30",
        checkedSha: renamed,
      },
    ]);
    expect(hookContext(start(clone.root, clone.home))).not.toContain("modified");
    fs.appendFileSync(path.join(clone.root, "src/b.ts"), "export const edited = 1;\n");
    expect(hookContext(start(clone.root, clone.home))).toContain(
      `now holds it. (2026-11-30 @${renamed}) [cited file modified since this note; check: src/b.ts]`,
    );

    // A depth-1 clone lacks the bullet's anchor commit: no tag, and nothing on stderr beyond a clean run.
    const shallow = cleanClone({ shallow: true });
    expect(git(shallow.root, "rev-parse", "--is-shallow-repository").trim()).toBe("true");
    expect(
      spawnSync("git", ["cat-file", "-e", `${anchor}^{commit}`], { cwd: shallow.root }).status,
    ).not.toBe(0);
    const lacking = start(shallow.root, shallow.home);
    expect(hookContext(lacking)).toContain("`src/a.ts`");
    expect(hookContext(lacking)).not.toContain("[cited file");
    expect(lacking.stderr).toBe(fresh.stderr);

    // Its first rename fill starts at the shallow boundary, so the history stored under the old path follows the rename.
    renameAndFill(shallow);
    expect(reading(shallow.root, shallow.home, "src/b.ts")).toMatch(
      /^History of src\/b\.ts .*\n#\d+ \S+ bugfix Ledger observed/,
    );
    const after = start(shallow.root, shallow.home);
    expect(hookContext(after)).not.toMatch(/\[cited file (modified|moved)/);
    expect(after.stderr).toBe(fresh.stderr);
  }, 30_000);
});

describe("durable memory anchors, stage 3", () => {
  test("stage 3: a second clone follows a symbol anchor through a rename and marks it unresolved once the symbol is gone", () => {
    const pad = Array.from({ length: 12 }, (_, i) => `export const line${i} = ${i};\n`).join("");
    const root = digestProject();
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src/a.ts"), `export function run() {}\n${pad}`);
    git(root, "init", "-q", "-b", "main");
    fs.appendFileSync(path.join(root, ".git/info/exclude"), ".crank/\n");
    gitCommit(root, "initial");
    expect(runCli(root, ["scan"]).status).toBe(0);

    // A digest of a session on that commit names the symbol it touched.
    const named = digestWith("Run observed");
    named.observations[0]!.files_read = ["src/a.ts"];
    named.observations[0]!.files_modified = [];
    named.observations[0]!.symbols = [{ file: "src/a.ts", name: "run" }];
    expect(journey(root, [{ lines: okStream(named) }], { hooks: true }).job.status).toBe(0);
    const id = /^#(\d+) /m.exec(search(root, "Run observed"))?.[1];
    expect(id).toBeDefined();
    expect(runCli(root, ["get", id!]).stdout).toContain("\nsymbols:\n  src/a.ts → run\n");

    const clone = secondClone(root);
    stopDigests(clone.home);
    fs.appendFileSync(path.join(clone.root, ".git/info/exclude"), ".crank/\n");
    const env = { CRANK_HOME: clone.home };
    const symbols = () => {
      const got = runCli(clone.root, ["get", id!], env);
      expect(got.status).toBe(0);
      return got.stdout.split("\nsymbols:\n")[1]?.split("\n")[0];
    };
    /** A commit, one hook run to write the churn head, then the graph job that fills renames and parses. */
    const commitAndParse = (message: string) => {
      gitCommit(clone.root, message);
      expect(
        runHook(
          "src/hooks/session-start.ts",
          JSON.stringify(claudeSessionStart(clone.root)),
          clone.root,
          env,
        ).status,
      ).toBe(0);
      expect(runCli(clone.root, ["graph-job", clone.root], env).status).toBe(0);
    };

    // Nothing parsed yet in the clone: the anchor prints as stored, with no verdict.
    expect(symbols()).toBe("  src/a.ts → run");

    git(clone.root, "mv", "src/a.ts", "src/b.ts");
    commitAndParse("rename a to b");
    expect(symbols()).toBe("  src/b.ts → run");

    fs.writeFileSync(path.join(clone.root, "src/b.ts"), `export function other() {}\n${pad}`);
    commitAndParse("drop run");
    expect(symbols()).toBe("  src/b.ts → run (unresolved)");
  }, 30_000);
});

describe("durable memory anchors, stage 4", () => {
  test("stage 4: a user preference accepted in one project reaches another project in the same home, not a second home, while a project convention travels with the repo", () => {
    const TERSE = "**Terse**: reply in two sentences";
    const TABS = "**Tabs**: this project indents with tabs";
    const root = digestProject();
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src/a.ts"), "export const a = 1;\n");
    fs.writeFileSync(
      path.join(root, ".crank/cerebrum.md"),
      `# Cerebrum\n\n## Project Conventions\n\n- ${TABS} (2026-11-01)\n\n## Memory\n`,
    );
    git(root, "init", "-q", "-b", "main");
    fs.appendFileSync(path.join(root, ".git/info/exclude"), ".crank/\n");
    gitCommit(root, "initial");

    // Project A's consolidation accepts a user_preference proposal and writes it under the home's preferences.md.
    seedMemory(root, [{ title: "Reply style", filesRead: ["src/a.ts"] }], {
      proposals: [{ kind: "user_preference", bullet: TERSE }],
    });
    const ran = journey(
      root,
      [
        { lines: okStream(digestWith("Reply style observed")) },
        {
          lines: okStreamOf({
            edits: [{ op: "add", heading: "user preferences", bullet: TERSE, proposal: 1 }],
            proposals: [{ id: 1, verdict: "accepted", reason: "the user said so" }],
            stale: [],
          }),
        },
      ],
      { hooks: true },
    );
    expect(ran.job.status).toBe(0);
    // Session start reads the stores; the consolidation above still writes the files.
    seedPreferences(ran.home, [{ text: TERSE }]);
    seedBullets(root, [{ kind: "project_convention", text: TABS, checkedDate: "2026-11-01" }]);

    const start = (dir: string, home: string) =>
      hookContext(
        runHook("src/hooks/session-start.ts", JSON.stringify(claudeSessionStart(dir)), dir, {
          CRANK_HOME: home,
        }),
      );

    // Project B in the same home: its own cerebrum, and the user's preference ahead of it.
    const other = digestProject();
    fs.appendFileSync(
      path.join(other, ".crank/cerebrum.md"),
      `- ${TABS.replace("Tabs", "Other")}\n`,
    );
    seedBullets(other, [{ kind: "project_convention", text: TABS.replace("Tabs", "Other") }]);
    const inOther = start(other, ran.home);
    expect(inOther).toContain("### User Preferences");
    expect(inOther).toContain(TERSE);
    expect(inOther).not.toContain(TABS);

    // A second home holds none of the preference, and the project's own convention reaches it with the repo.
    const clone = secondClone(root);
    stopDigests(clone.home);
    fs.appendFileSync(path.join(clone.root, ".git/info/exclude"), ".crank/\n");
    const elsewhere = start(clone.root, clone.home);
    expect(elsewhere).not.toContain("### User Preferences");
    expect(elsewhere).not.toContain(TERSE);
    expect(elsewhere).toContain("### Project Conventions");
    expect(elsewhere).toContain(TABS);
  }, 30_000);
});
