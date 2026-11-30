import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { claudePostRead, claudeSessionStart } from "./fixtures/payloads.ts";
import { CRANK_DIR, loadConfig, saveConfig } from "../src/hooks/lib/config.ts";
import type { Digest } from "../src/daemon/digest-prompt.ts";
import { okStream, okStreamOf } from "./fixtures/claude-scenarios.ts";
import { SAMPLE_DIGEST } from "./fixtures/digest-output.ts";
import {
  git,
  gitCommit,
  hookContext,
  registerClone,
  runCli,
  runHook,
  secondClone,
  seedMemory,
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
