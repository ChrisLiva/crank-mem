import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type * as sqlite from "node:sqlite";
import {
  claudePostBash,
  claudePostRead,
  claudePostWrite,
  claudeSessionStart,
} from "./fixtures/payloads.ts";
import { CRANK_DIR, defaultConfig, loadConfig, saveConfig } from "../src/hooks/lib/config.ts";
import { registerProject } from "../src/hooks/lib/registry.ts";
import { readUntouched } from "../src/hooks/lib/untouched.ts";
import {
  localDate,
  memoryPath,
  openStoreForWrite,
  readStoreSync,
} from "../src/hooks/lib/memory.ts";
import { STORE_TEXT } from "../src/hooks/lib/wire.ts";
import type { Digest } from "../src/daemon/digest-prompt.ts";
import { okStream, okStreamOf } from "./fixtures/claude-scenarios.ts";
import { SAMPLE_DIGEST } from "./fixtures/digest-output.ts";
import {
  commitLaterChange,
  git,
  gitCommit,
  gitCommitAt,
  commitFileAt,
  hookContext,
  holdCodeDb,
  makeCrankHome,
  plantMemory,
  readRecord,
  runCli,
  tempDir,
  runHook,
  seedBullets,
  seedMemory,
  seedPreferences,
  seedSessionText,
  setMtime,
  stopDigests,
  userRecord,
  withEnv,
} from "./helpers.ts";
import { journey, rerun } from "./fake-claude.ts";
import { projectId, realModelsDir, startDashboard } from "./release-fixtures.ts";
import { V1_DDL } from "./fixtures/schema-v1.ts";
import { V2_DDL } from "./fixtures/schema-v2.ts";
import { seedMarker, workspace } from "./workspace.ts";

const SESSION = "a46b6073-1111-2222-3333-444455556666";
const TRANSCRIPT = "/u/.claude/projects/-proj/551be959.jsonl";
const HOUR = 3_600_000;

function usageLines(root: string): Array<Record<string, unknown>> {
  return fs
    .readFileSync(path.join(path.dirname(memoryPath(root)), "usage.jsonl"), "utf-8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function sectionOf(ctx: string, header: string): string | undefined {
  return ctx.split("\n\n").find((s) => s.startsWith(header));
}

const lastLine = (root: string) => usageLines(root).at(-1);

/** A CLI env outside any Claude session, so its searches never count toward a project's follow-through. */
const sessionless = (ws: Ws) => ({ CRANK_HOME: ws.home, CLAUDECODE: "" });

type Ws = ReturnType<typeof workspace>;

/** A transcript past MIN_DELTA_CHARS that reads `<H>/src/h.ts`, `<storefront>/src/a.ts` and `<payments>/src/a.ts`. */
function crossTranscript(ws: Ws): {
  transcript: string;
  last: { uuid: string; timestamp: string };
} {
  const files = [
    path.join(ws.H, "src/h.ts"),
    path.join(ws.storefront, "src/a.ts"),
    path.join(ws.payments, "src/a.ts"),
  ];
  const at = (i: number) => `2026-01-02T00:00:0${i}.000Z`;
  const records = [
    userRecord("x-0", at(0), "read these files ".repeat(150)),
    ...files.map((f, i) => readRecord(`x-${i + 1}`, at(i + 1), f)),
  ];
  return {
    transcript: records.join("\n") + "\n",
    last: { uuid: `x-${files.length}`, timestamp: at(files.length) },
  };
}

const observation = (
  title: string,
  files_read: string[],
  files_modified: string[] = [],
): Digest["observations"][number] => ({
  type: "discovery",
  title,
  narrative: `${title}, in words.`,
  facts: [],
  files_read,
  files_modified,
});

const digestOf = (observations: Digest["observations"]): Digest => ({
  ...SAMPLE_DIGEST,
  observations,
  summary: { ...SAMPLE_DIGEST.summary, next_steps: "Ship the storefront fix" },
});

/** The digest journey 1 scripts: `Cross fix` across all three projects, `Clone note` on an unowned clone. */
const crossDigest = (ws: Ws): Digest =>
  digestOf([
    observation(
      "Cross fix",
      [path.join(ws.storefront, "src/a.ts"), "../payments-api/src/a.ts"],
      [path.join(ws.H, "src/h.ts")],
    ),
    observation("Clone note", [path.join(ws.H, "clones/u/x.ts")]),
  ]);

const BULLETS = ["Storefront bullet", "Payments bullet", "Cross bullet", "Lost bullet"];

const acceptFirst = (bullet: string) =>
  okStreamOf({
    edits: [{ op: "add", heading: "Memory", bullet, proposal: 1 }],
    proposals: [{ id: 1, verdict: "accepted", reason: "the code holds it" }],
    stale: [],
  });

/**
 * Journey 1's digest: storefront and H each seeded with one row the prompt shows, then `crossDigest` with one
 * proposal per project name (`storefront`, `payments-api`, `cross-repo`, `nowhere`) and stale flags on
 * storefront's row, an unshown storefront id and H's row by `#<hid>`; consolidations scripted in name
 * order, then H's.
 */
function proposalJourney(ws: Ws) {
  const [sid] = seedMemory(ws.storefront, [
    { title: "Front seed", narrative: "Seeded front words.", filesRead: ["src/a.ts"] },
  ]);
  const [hid] = seedMemory(ws.H, [
    { title: "Home seed", narrative: "Seeded home words.", filesRead: ["src/h.ts"] },
  ]);
  const output: Digest = {
    ...crossDigest(ws),
    proposals: [
      { kind: "memory", bullet: "Storefront bullet", project: "storefront" },
      { kind: "memory", bullet: "Payments bullet", project: "payments-api" },
      { kind: "memory", bullet: "Cross bullet", project: "cross-repo" },
      { kind: "memory", bullet: "Lost bullet", project: "nowhere" },
    ],
    stale: [
      { id: `storefront#${sid}`, reason: "outdated" },
      { id: "storefront#999", reason: "unlisted" },
      { id: `#${hid}`, reason: "replaced" },
    ],
  };
  const { transcript } = crossTranscript(ws);
  const j = journey(
    ws.H,
    [
      { lines: okStream(output) },
      { lines: okStreamOf({ edits: [], proposals: [], stale: [] }) },
      { lines: acceptFirst("Storefront bullet") },
      { lines: acceptFirst("Cross bullet") },
    ],
    { home: ws.home, transcript },
  );
  return { ...j, sid: sid!, hid: hid! };
}

/** The observation lines of a search's stdout: the proposal journey's accepted bullets sit in the stores now, so a search can list them too. */
function observationLines(stdout: string): string[] {
  return stdout.split("\n").filter((line) => line !== "" && !/^\S*#b\d/.test(line));
}

function searchIds(ws: Ws, root: string, query: string): number[] {
  return runCli(root, ["search", query], sessionless(ws))
    .stdout.split("\n")
    .filter((l) => /^#\d/.test(l))
    .map((l) => Number(/^#(\d+)/.exec(l)![1]));
}

const getText = (ws: Ws, root: string, id: number) =>
  runCli(root, ["get", String(id)], sessionless(ws)).stdout;

const staleLine = (ws: Ws, root: string, id: number) =>
  getText(ws, root, id)
    .split("\n")
    .find((l) => l.startsWith("stale: "));

const sessionStart = (ws: Ws, root: string) =>
  hookContext(
    runHook("src/hooks/session-start.ts", JSON.stringify(claudeSessionStart(root)), root, {
      CRANK_HOME: ws.home,
    }),
  );

describe("cross-repo memory", () => {
  test("journey 1: a session started in H captures across projects", async () => {
    const ws = workspace();
    const hook = (name: string, payload: object) =>
      runHook(`src/hooks/${name}.ts`, JSON.stringify(payload), undefined, { CRANK_HOME: ws.home });
    const scratchSessions = () =>
      withEnv({ CRANK_HOME: ws.home }, readUntouched).find((r) => r.root === ws.scratch)?.sessions;

    expect(hook("session-start", claudeSessionStart(ws.H)).status).toBe(0);

    const storefrontFile = path.join(ws.storefront, "src/a.ts");

    const scratchFile = path.join(ws.scratch, "a.ts");
    expect(hook("post-write", claudePostWrite(ws.H, scratchFile)).status).toBe(0);
    expect(scratchSessions()).toEqual([SESSION]);

    const numericId = { ...claudePostWrite(ws.H, scratchFile), session_id: 7 };
    expect(hook("post-write", numericId).status).toBe(0);
    expect(scratchSessions()).toEqual([SESSION]);

    const r = withEnv({ CRANK_HOME: ws.home }, readUntouched).find((e) => e.root === ws.scratch)!;
    const stats = runCli(ws.H, ["stats"], { ...sessionless(ws), TZ: "UTC" });
    expect(stats.stdout).toContain(
      `  not installed:    1\n    ${ws.scratch}  last seen ${localDate(r.lastSeenMs)}\n`,
    );

    const read = (file: string, stem: string, agentId?: string) =>
      hook(
        "post-read",
        claudePostRead(ws.H, file, `/u/.claude/projects/-h/${stem}.jsonl`, agentId),
      );
    const payFile = path.join(ws.payments, "src/a.ts");
    seedMarker(ws.payments);
    fs.writeFileSync(
      path.join(ws.payments, ".crank/cerebrum.md"),
      "## Memory\n- FILEMARKER zebra (2026-01-01)\n",
    );
    const first = read(payFile, "9c000001");
    expect(first.status).toBe(0);
    const block = hookContext(first);
    const head =
      "Excerpt of project `payments-api`'s cerebrum.\n" +
      "Recall there: `crank-mem search --project payments-api <query>`; its ids show as `payments-api#<id>`.\n\n";
    expect(block).toStartWith(head);
    expect(block).toContain("- **Marker**: project payments-api. (2026-01-02)");
    expect(block).not.toContain("FILEMARKER");
    expect(block).not.toContain("History of");
    const marker = fs.readFileSync(path.join(ws.home, "seen/9c000001-main.seen"), "utf-8");
    expect(marker.split("\n")).toContain(`cerebrum:${ws.payments}`);
    expect(read(payFile, "9c000001").stdout).not.toContain("Excerpt of");
    expect(hookContext(read(payFile, "9c000001", "sub1"))).toStartWith(head);

    expect(read(path.join(ws.H, "src/h.ts"), "9c000002").stdout).not.toContain("Excerpt of");
    const untouchedFile = path.join(ws.home, "untouched.json");
    const untouchedBefore = fs.readFileSync(untouchedFile, "utf-8");
    const rootRead = read(ws.storefront, "9c000003");
    expect([rootRead.status, rootRead.stdout]).toEqual([0, ""]);
    expect(fs.readFileSync(untouchedFile, "utf-8")).toBe(untouchedBefore);

    fs.writeFileSync(path.join(ws.payments, ".env"), "SECRET=1\n");
    expect(read(path.join(ws.payments, ".env"), "9c000004").stdout).not.toContain("Excerpt of");
    const absent = read(path.join(ws.payments, "src/none.ts"), "9c000005").stdout;
    expect(absent).not.toContain("Excerpt of");

    const noStore = read(storefrontFile, "9c000006");
    expect(noStore.status).toBe(0);
    expect(noStore.stdout).not.toContain("Excerpt of");

    // Consolidation waits while a cerebrum.md is still on disk.
    fs.rmSync(path.join(ws.payments, ".crank/cerebrum.md"));
    const { sid, hid, job, fake } = proposalJourney(ws);
    expect(job.status).toBe(0);
    const pCalls = fake.calls().filter((c) => c.argv.includes("-p"));
    expect(pCalls.map((c) => c.cwd)).toEqual(
      [path.join(ws.home, "run"), ws.payments, ws.storefront, ws.H].map((d) => fs.realpathSync(d)),
    );
    const bullets = (stdin: string) => BULLETS.filter((b) => stdin.includes(b));
    expect(pCalls.slice(1).map((c) => bullets(c.stdin))).toEqual([
      ["Payments bullet"],
      ["Storefront bullet"],
      ["Cross bullet", "Lost bullet"],
    ]);
    const bullet = (root: string, id: number) => runCli(root, ["get", `b${id}`], sessionless(ws));
    expect(bullet(ws.storefront, 1).stdout).toContain("Storefront bullet");
    expect(bullet(ws.storefront, 2).status).toBe(1);
    expect(bullet(ws.H, 1).stdout).toContain("Cross bullet");
    expect(staleLine(ws, ws.storefront, sid)).toContain("outdated");
    expect(staleLine(ws, ws.H, hid)).toContain("replaced");
    expect(runCli(ws.storefront, ["stats"], sessionless(ws)).stdout).toContain(
      "\n  stale:            1\n",
    );
    for (const root of [ws.storefront, ws.payments]) {
      const ids = searchIds(ws, root, "Cross fix");
      expect(ids).toHaveLength(1);
      const got = getText(ws, root, ids[0]!);
      expect(got).toContain("\nfiles read: src/a.ts\n");
      expect(got).toContain("\nfiles modified: (none)");
    }
    const [hCross] = searchIds(ws, ws.H, "Cross fix");
    const hGot = getText(ws, ws.H, hCross!);
    expect(hGot).toContain("\nfiles read: (none)\n");
    expect(hGot).toContain("\nfiles modified: src/h.ts");
    const clone = searchIds(ws, ws.H, "Clone note");
    expect(clone).toHaveLength(1);
    expect(getText(ws, ws.H, clone[0]!)).toContain("\nfiles read: (none)\n");

    const hStart = sessionStart(ws, ws.H);
    expect(hStart).toContain("- Search also covers linked projects: payments-api, storefront.");
    expect(hStart).toContain("Ship the storefront fix");
    expect(sessionStart(ws, ws.storefront)).not.toContain("Ship the storefront fix");

    const cli = (args: string[]) => runCli(ws.H, args, sessionless(ws));
    const [cid] = searchIds(ws, ws.storefront, "Cross fix");
    const cross = cli(["get", `storefront#${cid}`]);
    expect(cross.status).toBe(0);
    expect(lastLine(ws.storefront)).toMatchObject({
      channel: "get",
      requested: [cid],
      found: [cid],
    });
    expect(lastLine(ws.H)).toMatchObject({ channel: "get", requested: [], found: [] });
    expect(cross.stdout.split("\n")[0]).toMatch(
      new RegExp(`^storefront#${cid} \\d{4}-\\d\\d-\\d\\d discovery Cross fix$`),
    );
    expect(cross.stdout).toContain("\nfiles read: src/a.ts\n");
    expect(cli(["get", `#${hid}`, `storefront#${cid}`])).toMatchObject({
      status: 0,
      stdout: `${getText(ws, ws.H, hid)}\n${cross.stdout}`,
    });
    expect(cli(["get", `H#${hid}`]).stdout).toStartWith(`#${hid} `);

    const around = cli(["timeline", `storefront#${cid}`]);
    expect(around.status).toBe(0);
    const aroundLines = around.stdout.split("\n").filter(Boolean);
    expect(aroundLines.length).toBeGreaterThan(1);
    for (const line of aroundLines) expect(line).toMatch(/^storefront#\d+ /);
    expect(lastLine(ws.H)).toMatchObject({ channel: "timeline", anchor: cid, depth: 5, ids: [] });
    expect(cli(["timeline", "storefront#999999"])).toMatchObject({
      status: 1,
      stderr: "crank-mem: no observation storefront#999999.\n",
    });
    expect(cli(["timeline", "H#99999"])).toMatchObject({
      status: 1,
      stderr: "crank-mem: no observation #99999.\n",
    });

    const [ledgerId, backId] = seedMemory(ws.H, [
      {
        title: "Ledger rules",
        narrative: "The ledger closes nightly; each ledger row settles in the ledger.",
        filesRead: ["src/h.ts"],
      },
      {
        title: "Back office",
        narrative: "Seeded for the ledger check too.",
        filesRead: ["src/h.ts"],
      },
    ]);
    const [frontId] = seedMemory(ws.storefront, [
      { title: "Front only", narrative: "Seeded for the ledger check.", filesRead: ["src/b.ts"] },
    ]);
    const found = (...args: string[]) => observationLines(cli(["search", ...args]).stdout);
    const ledgerLine = expect.stringMatching(new RegExp(`^#${ledgerId} .* Ledger rules$`));
    const backLine = expect.stringMatching(new RegExp(`^#${backId} .* Back office$`));
    const frontLine = expect.stringMatching(new RegExp(`^storefront#${frontId} .* Front only$`));
    expect(found("Front only")).toEqual([frontLine]);
    expect(found("ledger")).toEqual([ledgerLine, frontLine, backLine]);
    expect(found("ledger", "--limit", "2")).toEqual([ledgerLine, frontLine]);
    expect(found("Cross fix")).toEqual([expect.stringMatching(new RegExp(`^#${hCross} `))]);

    plantMemory(ws.payments, "newer");
    const paymentsUsage = usageLines(ws.payments).length;
    const hUsage = usageLines(ws.H).length;
    expect(cli(["get", "payments-api#1"])).toMatchObject({
      status: 1,
      stdout: "",
      stderr: "crank-mem: no observation found.\n",
    });
    expect(usageLines(ws.payments)).toHaveLength(paymentsUsage);
    expect(usageLines(ws.H)).toHaveLength(hUsage + 1);
    expect(lastLine(ws.H)).toMatchObject({ channel: "get", requested: [], found: [] });
    expect(cli(["get", `#${hid}`, "payments-api#1"])).toMatchObject({
      status: 0,
      stdout: getText(ws, ws.H, hid),
    });
    expect(cli(["timeline", "payments-api#1"])).toMatchObject({
      status: 1,
      stdout: "",
      stderr: STORE_TEXT.newer.note + "\n",
    });
    const closed = cli(["search", "Cross fix"]);
    expect(observationLines(closed.stdout)).toEqual([
      expect.stringMatching(new RegExp(`^#${hCross} `)),
    ]);
    expect(closed.stderr).not.toContain(STORE_TEXT.newer.note);
    expect(closed.stderr).not.toContain("payments");

    const sessioned = { CRANK_HOME: ws.home, CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "sess-1" };
    expect(runCli(ws.H, ["search", "Front only"], sessioned).status).toBe(0);
    const searched = { channel: "search", session: "sess-1", query: "Front only" };
    expect(lastLine(ws.H)).toMatchObject({ ...searched, ids: [] });
    expect(lastLine(ws.storefront)).toMatchObject({ ...searched, ids: [frontId] });
    expect(runCli(ws.H, ["get", `storefront#${frontId}`], sessioned).status).toBe(0);
    const dash = await startDashboard(ws.home, ["--port", "0"]);
    try {
      const res = await dash.get(`/api/projects/${projectId(ws.storefront)}/usage?days=7`);
      expect(res.status).toBe(200);
      expect(((await res.json()) as { followThrough: unknown }).followThrough).toBe(1);
    } finally {
      await dash.stop();
    }
  }, 30_000);

  test("a linked store's graph list follows the pairs", () => {
    /** H's `search "src/h.ts"` lines, with H's row on `src/h.ts` citing `refs` and linking `links`. */
    const run = (refs: { project: string; path: string; kind: "read" }[], links: string[]) => {
      const ws = workspace();
      sessionStart(ws, ws.H);
      const [hid] = seedMemory(
        ws.H,
        [{ title: "Home pair", narrative: "Pairs the pay file.", filesRead: ["src/h.ts"], refs }],
        { links },
      );
      const [ledger] = seedMemory(ws.payments, [
        {
          title: "Ledger close",
          narrative: "Batches settle overnight.",
          filesRead: ["src/pay.ts"],
        },
        { title: "Pay home row", narrative: "Unpaired words here.", filesRead: ["src/h.ts"] },
      ]);
      const lines = runCli(ws.H, ["search", "src/h.ts"], sessionless(ws)).stdout;
      return { hid: hid!, ledger: ledger!, lines: lines.split("\n").filter(Boolean) };
    };
    const homeLine = (hid: number) => expect.stringMatching(new RegExp(`^#${hid} .* Home pair$`));

    const paired = run([{ project: "payments-api", path: "src/pay.ts", kind: "read" }], []);
    expect(paired.lines).toEqual([
      homeLine(paired.hid),
      expect.stringMatching(new RegExp(`^payments-api#${paired.ledger} .* Ledger close$`)),
    ]);
    const unpaired = run([], ["payments-api"]);
    expect(unpaired.lines).toEqual([homeLine(unpaired.hid)]);
  }, 30_000);

  test("a modified file in another project links it from the entry project", () => {
    const ws = workspace();
    const { transcript } = crossTranscript(ws);
    const output = digestOf([
      observation("Front edit", [], [path.join(ws.storefront, "src/a.ts")]),
    ]);
    const { job, fake } = journey(ws.H, [{ lines: okStream(output) }], {
      home: ws.home,
      transcript,
    });
    expect(job.status).toBe(0);
    expect(fake.calls().filter((c) => c.argv.includes("-p"))).toHaveLength(1);
    expect(sessionStart(ws, ws.H)).toContain("- Search also covers linked projects: storefront.");
    expect(searchIds(ws, ws.H, "Front edit")).toEqual([]);
  }, 30_000);

  test("each written store is embedded and snapshotted", () => {
    const ws = workspace();
    fs.symlinkSync(realModelsDir(), path.join(ws.home, "models"));
    const { transcript } = crossTranscript(ws);
    const output = digestOf([
      observation("Both reads", [path.join(ws.storefront, "src/a.ts"), "../payments-api/src/a.ts"]),
    ]);
    const { job } = journey(ws.H, [{ lines: okStream(output) }], {
      home: ws.home,
      transcript,
    });
    expect(job.status).toBe(0);
    for (const root of [ws.storefront, ws.payments]) {
      const stats = runCli(root, ["stats"], { CRANK_HOME: ws.home }).stdout;
      expect(stats).toContain("\n  unembedded:       0\n");
      expect(fs.readdirSync(path.join(root, ".crank/backups/memory"))).toHaveLength(1);
    }
  }, 90_000);

  test("a proposal alone gives its project a share", () => {
    const ws = workspace();
    const { transcript } = crossTranscript(ws);
    const output: Digest = {
      ...digestOf([observation("Home only", [path.join(ws.H, "src/h.ts")])]),
      proposals: [{ kind: "memory", bullet: "Front only", project: "storefront" }],
    };
    const { job, fake } = journey(
      ws.H,
      [{ lines: okStream(output) }, { lines: okStreamOf({ edits: [], proposals: [], stale: [] }) }],
      { home: ws.home, transcript },
    );
    expect(job.status).toBe(0);
    const front = fake
      .calls()
      .filter((c) => c.argv.includes("-p") && c.cwd === fs.realpathSync(ws.storefront));
    expect(front).toHaveLength(1);
    expect(front[0]!.stdin).toContain("Front only");
  }, 30_000);

  test("an entry store that will not open writes no share", () => {
    const ws = workspace();
    const { transcript } = crossTranscript(ws);
    const j = journey(ws.H, [{ lines: okStream(crossDigest(ws)) }], {
      home: ws.home,
      transcript,
      skipJob: true,
    });
    plantMemory(ws.H, "unreadable");
    expect(rerun(j).status).toBe(1);
    const search = runCli(ws.storefront, ["search", "Cross fix"], { CRANK_HOME: ws.home });
    expect(search.stdout).not.toContain("Cross fix");
  }, 30_000);

  test("a share written before the entry write fails stays, and the retry skips it", () => {
    const ws = workspace();
    const { transcript } = crossTranscript(ws);
    const j = journey(ws.H, [{ lines: okStream(crossDigest(ws)) }], {
      home: ws.home,
      transcript,
      skipJob: true,
    });
    seedMemory(ws.H, []);
    const db = memoryPath(ws.H);
    const shares = () =>
      runCli(ws.storefront, ["search", "Cross fix"], { CRANK_HOME: ws.home })
        .stdout.split("\n")
        .filter((l) => l.startsWith("#"));
    fs.chmodSync(db, 0o444);
    try {
      expect(rerun(j).status).not.toBe(0);
      expect(shares()).toHaveLength(1);
    } finally {
      // SQLite creates the -wal and -shm files with the store's 0444 mode.
      for (const f of [db, `${db}-wal`, `${db}-shm`]) {
        if (fs.existsSync(f)) fs.chmodSync(f, 0o644);
      }
    }
    expect(rerun(j).status).toBe(0);
    expect(shares()).toHaveLength(1);
    expect(searchIds(ws, ws.H, "Cross fix")).toHaveLength(1);
  }, 30_000);

  test("a share is skipped for a project with digests off, a newer store, or a store that will not open", () => {
    const run = (setUp: (ws: Ws) => () => void) => {
      const ws = workspace();
      const { transcript } = crossTranscript(ws);
      const output = digestOf([
        observation(
          "Cross fix",
          [path.join(ws.storefront, "src/a.ts"), path.join(ws.payments, "src/a.ts")],
          [path.join(ws.H, "src/h.ts")],
        ),
      ]);
      const restore = setUp(ws);
      try {
        const { job } = journey(ws.H, [{ lines: okStream(output) }], {
          home: ws.home,
          transcript,
        });
        const search = (root: string) =>
          runCli(root, ["search", "Cross fix"], { CRANK_HOME: ws.home });
        const hits = (root: string) =>
          search(root)
            .stdout.split("\n")
            .filter((l) => l.includes("Cross fix")).length;
        return { ws, job, search, hits };
      } finally {
        restore();
      }
    };

    const off = run((ws) => {
      fs.rmSync(path.join(ws.storefront, ".crank/config.local.json"));
      return () => {};
    });
    expect(off.job.status).toBe(0);
    expect(off.search(off.ws.storefront).stdout).not.toContain("Cross fix");
    expect(off.search(off.ws.storefront).stdout).toContain("crank-mem: no memory exists yet.");
    expect([off.hits(off.ws.H), off.hits(off.ws.payments)]).toEqual([1, 1]);
    expect(off.job.stderr).not.toContain("share for storefront");

    const newer = run((ws) => {
      plantMemory(ws.storefront, "newer");
      return () => {};
    });
    expect(newer.job.status).toBe(0);
    expect(newer.job.stderr).not.toContain("storefront");
    const newerSearch = newer.search(newer.ws.storefront);
    expect([newerSearch.status, newerSearch.stdout]).toEqual([1, ""]);

    const older = run((ws) => {
      const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite;
      const db = new mod.DatabaseSync(memoryPath(ws.storefront));
      db.exec(V1_DDL);
      db.exec(V2_DDL);
      db.exec("PRAGMA user_version = 2");
      db.close();
      return () => {};
    });
    expect(older.job.status).toBe(0);
    const snapshots = fs.readdirSync(path.join(older.ws.storefront, ".crank/backups/memory"));
    expect(snapshots.filter((f) => f.endsWith("-v2.db"))).toHaveLength(1);
    expect(older.hits(older.ws.storefront)).toBe(1);

    const skipLine = (stderr: string, reason: string) =>
      stderr
        .split("\n")
        .filter((l) => l.includes("share for storefront skipped") && l.includes(reason));
    const unreadable = run((ws) => {
      plantMemory(ws.storefront, "unreadable");
      return () => {};
    });
    expect(unreadable.job.status).toBe(0);
    expect(skipLine(unreadable.job.stderr, "unreadable")).toHaveLength(1);
    expect([unreadable.hits(unreadable.ws.H), unreadable.hits(unreadable.ws.payments)]).toEqual([
      1, 1,
    ]);

    const readOnly = run((ws) => {
      seedMemory(ws.storefront, []);
      const db = memoryPath(ws.storefront);
      fs.chmodSync(db, 0o444);
      return () => fs.chmodSync(db, 0o644);
    });
    expect(readOnly.job.status).toBe(0);
    expect(skipLine(readOnly.job.stderr, "ERR_SQLITE_ERROR")).toHaveLength(1);
    expect([readOnly.hits(readOnly.ws.H), readOnly.hits(readOnly.ws.payments)]).toEqual([1, 1]);
  }, 90_000);

  test("an observation only a skipped project's files cite stays in the entry store, and a share already at the session's position is not written twice", () => {
    const run = (
      setUp: (ws: Ws, last: { uuid: string; timestamp: string }) => void,
      digest: (ws: Ws) => Digest = (ws) =>
        digestOf([observation("Front fix", [path.join(ws.storefront, "src/a.ts")])]),
    ) => {
      const ws = workspace();
      const { transcript, last } = crossTranscript(ws);
      setUp(ws, last);
      const { job } = journey(ws.H, [{ lines: okStream(digest(ws)) }], {
        home: ws.home,
        transcript,
      });
      expect(job.status).toBe(0);
      return { ws, hits: (root: string, query = "Front fix") => searchIds(ws, root, query).length };
    };
    const holdAt = (ws: Ws, last: { uuid: string; timestamp: string }) =>
      seedMemory(ws.storefront, [], { session: "s1", next: last });
    const off = run((ws) => fs.rmSync(path.join(ws.storefront, ".crank/config.local.json")));
    const unreadable = run((ws) => plantMemory(ws.storefront, "unreadable"));
    const written = run(() => {});
    const held = run(holdAt);
    expect({
      off: off.hits(off.ws.H),
      unreadable: unreadable.hits(unreadable.ws.H),
      written: written.hits(written.ws.H),
      held: held.hits(held.ws.H),
    }).toEqual({
      off: 1,
      unreadable: 1,
      written: 0,
      held: 0,
    });

    // A share already at the session's position is not written twice: the other projects still get theirs.
    const twice = run(holdAt, crossDigest);
    expect([
      twice.hits(twice.ws.storefront, "Cross fix"),
      twice.hits(twice.ws.H, "Cross fix"),
      twice.hits(twice.ws.payments, "Cross fix"),
    ]).toEqual([0, 1, 1]);
  }, 90_000);

  test("a share's head is a commit of the share's own repo, dated at or before the transcript's end", () => {
    const ws = workspace();
    const { transcript } = crossTranscript(ws);
    commitFileAt(ws.H, "src/h.ts", "2026-01-01T12:00:00Z");
    gitCommitAt(ws.storefront, "before", "2026-01-01T12:00:00Z");
    const before = git(ws.storefront, "rev-parse", "HEAD").trim();
    fs.writeFileSync(path.join(ws.storefront, "src/a.ts"), "export const storefront = 2;\n");
    gitCommitAt(ws.storefront, "after", "2026-01-03T12:00:00Z");
    const { job } = journey(
      ws.H,
      [
        {
          lines: okStream(
            digestOf([observation("Front fix", [path.join(ws.storefront, "src/a.ts")])]),
          ),
        },
      ],
      { home: ws.home, transcript },
    );
    expect(job.status).toBe(0);
    const read = readStoreSync(ws.storefront, (m) => m.digestHeads());
    expect(read).toEqual({ status: "open", value: [before] });
  }, 90_000);

  test("search --project still gives the current project its line when the named store will not open", () => {
    const states = ["missing", "unreadable", "newer"] as const;
    for (const state of states) {
      const ws = workspace();
      seedMemory(ws.H, [{ title: "Home only note", filesRead: ["src/h.ts"] }]);
      if (state !== "missing") plantMemory(ws.payments, state);
      const run = runCli(
        ws.H,
        ["search", "Pay fact", "--project", "payments-api"],
        sessionless(ws),
      );
      expect([state, run.status]).toEqual([state, state === "missing" ? 0 : 1]);
      expect([state, lastLine(ws.H)]).toEqual([
        state,
        expect.objectContaining({ channel: "search", query: "Pay fact", ids: [] }),
      ]);
    }
  }, 30_000);

  test("init names a project whose name another installed project has", () => {
    const ws = workspace();
    const initIn = (parent: string) => {
      const root = path.join(parent, "storefront");
      fs.mkdirSync(root);
      const run = runCli(root, ["init", "--yes", "--codex", "skip"], { CRANK_HOME: ws.home });
      expect(run.status).toBe(0);
      return JSON.parse(fs.readFileSync(path.join(root, ".crank/config.json"), "utf-8")).name;
    };
    expect(initIn(tempDir("crank-dup-"))).toBe("storefront-2");
    expect(initIn(tempDir("crank-dup-"))).toBe("storefront-3");
    expect(initIn(tempDir("crank-dup-"))).toBe("storefront-4");
  }, 30_000);

  test("a lookup by a name two projects share reads the newest and names both", () => {
    const ws = workspace();
    const twin = path.join(fs.realpathSync(tempDir("crank-twin-")), "shop");
    fs.mkdirSync(path.join(twin, CRANK_DIR), { recursive: true });
    saveConfig(path.join(twin, CRANK_DIR), { ...defaultConfig(), name: "storefront" });
    Bun.sleepSync(2);
    withEnv({ CRANK_HOME: ws.home }, () => registerProject(twin));
    seedMemory(ws.storefront, [{ title: "Old fact", filesRead: ["src/a.ts"] }]);
    const [twinId] = seedMemory(twin, [{ title: "Twin fact", filesRead: ["src/a.ts"] }]);
    const warning =
      `crank-mem: 2 projects are named storefront (${twin}, ${ws.storefront}); reading ${twin}, ` +
      'the newest. Give one a distinct "name" in its .crank/config.json.\n';

    const search = runCli(ws.H, ["search", "fact", "--project", "storefront"], sessionless(ws));
    expect(search.stderr.split("\n").filter((l) => `${l}\n` === warning)).toHaveLength(1);
    expect(search.stdout).toMatch(new RegExp(`^storefront#${twinId} .* Twin fact\n$`));
    const get = runCli(
      ws.H,
      ["get", `storefront#${twinId}`, `storefront#${twinId}`],
      sessionless(ws),
    );
    expect([get.status, get.stderr]).toEqual([0, warning]);
  }, 30_000);

  test("get names the linked project in a replaced-by handle, and the current project by a bare prefix", () => {
    const ws = workspace();
    const [old] = seedBullets(ws.storefront, [{ kind: "memory", text: "**Old**: stale fact." }]);
    const opened = openStoreForWrite(ws.storefront);
    if (opened.status !== "open") throw new Error(`store is ${opened.status}`);
    try {
      opened.memory.recordConsolidation({
        outcome: "ok",
        startedMs: Date.now(),
        model: null,
        costUsd: 0,
        sent: [],
        decided: [],
        verdicts: [],
        edits: [
          { op: "replace", id: old!, text: "**New**: fresh fact.", reason: "r", proposal: null },
        ],
        today: "2026-01-02",
        due: new Set(),
      });
    } finally {
      opened.memory.close();
    }
    const replacedBy = (cwd: string, handle: string) =>
      runCli(cwd, ["get", handle], sessionless(ws))
        .stdout.split("\n")
        .find((l) => l.startsWith("replaced by:"));
    expect(replacedBy(ws.H, `storefront#b${old}`)).toBe(`replaced by: storefront#b${old! + 1}`);
    expect(replacedBy(ws.storefront, `b${old}`)).toBe(`replaced by: #b${old! + 1}`);
  }, 30_000);

  test("a ref resolves by id after its project is renamed", () => {
    const ws = workspace();
    gitCommit(ws.storefront, "init");
    for (const root of [ws.storefront, ws.payments]) {
      const crankDir = path.join(root, CRANK_DIR);
      const id = git(root, "rev-list", "--max-parents=0", "--first-parent", "HEAD").trim();
      saveConfig(crankDir, { ...loadConfig(crankDir), id });
    }
    const at = (i: number) => `2026-01-02T00:00:0${i}.000Z`;
    const files = [path.join(ws.storefront, "src/a.ts"), path.join(ws.payments, "src/a.ts")];
    const transcript =
      [
        userRecord("x-0", at(0), "read these files ".repeat(150)),
        ...files.map((f, i) => readRecord(`x-${i + 1}`, at(i + 1), f)),
      ].join("\n") + "\n";
    const digested = journey(
      ws.storefront,
      [{ lines: okStream(digestOf([observation("Cross fix", files)])) }],
      { home: ws.home, transcript },
    );
    expect(digested.job.status).toBe(0);
    const [payId] = seedMemory(ws.payments, [{ title: "Payments fact", filesRead: ["src/a.ts"] }]);

    const payDir = path.join(ws.payments, CRANK_DIR);
    saveConfig(payDir, { ...loadConfig(payDir), name: "billing" });
    const read = runHook(
      "src/hooks/post-read.ts",
      JSON.stringify(
        claudePostRead(ws.storefront, files[0]!, "/u/.claude/projects/-sf/7a0c0003.jsonl"),
      ),
      ws.storefront,
      { CRANK_HOME: ws.home },
    );
    expect(read.status).toBe(0);
    const ctx = hookContext(read);
    expect(ctx).toContain("\n\nHistory of billing/src/a.ts, paired with src/a.ts:\nbilling#");
    expect(ctx).not.toContain("payments-api");
    const handle = `billing#${payId}`;
    expect(ctx).toContain(`${handle} `);
    const got = runCli(ws.storefront, ["get", handle], sessionless(ws));
    expect(got.status).toBe(0);
    expect(got.stdout).toContain("Payments fact");
  }, 30_000);

  test("a pair's stored path that its project later renamed still reaches the history under the old name, in post-read and in search", () => {
    const ws = workspace();
    stopDigests(ws.home);
    const env = sessionless(ws);
    fs.writeFileSync(path.join(ws.payments, "src/pay.ts"), "export const pay = 1;\n");
    gitCommit(ws.payments, "add pay");
    const before = git(ws.payments, "rev-parse", "HEAD").trim();
    seedMemory(ws.payments, [{ title: "Pay fact", filesRead: ["src/pay.ts"] }], { head: before });
    git(ws.payments, "mv", "src/pay.ts", "src/pay2.ts");
    gitCommit(ws.payments, "rename pay");
    expect(
      runHook(
        "src/hooks/session-start.ts",
        JSON.stringify(claudeSessionStart(ws.payments)),
        ws.payments,
        env,
      ).status,
    ).toBe(0);
    expect(runCli(ws.payments, ["graph-job", ws.payments], env).status).toBe(0);
    seedMemory(ws.storefront, [
      {
        title: "Cart calls pay",
        filesRead: ["src/a.ts"],
        refs: [{ project: "payments-api", path: "src/pay2.ts", kind: "read" }],
      },
    ]);

    const read = runHook(
      "src/hooks/post-read.ts",
      JSON.stringify(
        claudePostRead(ws.storefront, path.join(ws.storefront, "src/a.ts"), TRANSCRIPT),
      ),
      ws.storefront,
      env,
    );
    expect(read.status).toBe(0);
    expect(hookContext(read)).toMatch(
      /\n\nHistory of payments-api\/src\/pay2\.ts, paired with src\/a\.ts:\npayments-api#\d+ .* Pay fact$/,
    );

    const found = runCli(ws.storefront, ["search", "Pay fact", "--file", "src/a.ts"], env);
    expect(found.status).toBe(0);
    expect(found.stdout).toMatch(/^payments-api#\d+ .* Pay fact$/m);
  }, 30_000);

  test("journey 2: recall from the other side", () => {
    const ws = workspace();
    const read = (file: string) =>
      runHook(
        "src/hooks/post-read.ts",
        JSON.stringify(claudePostRead(ws.H, file, TRANSCRIPT)),
        ws.H,
        { CRANK_HOME: ws.home },
      );

    const storefrontFile = path.join(ws.storefront, "src/a.ts");
    const [storefrontId] = seedMemory(ws.storefront, [
      { title: "Storefront fact", filesRead: ["src/a.ts"] },
    ]);
    setMtime(storefrontFile, Date.now() - HOUR);
    const first = read(storefrontFile);
    expect(first.status).toBe(0);
    const ctx = hookContext(first);
    expect(ctx).toStartWith("History of src/a.ts (open one: `crank-mem get <id>`):\nstorefront#");
    expect(ctx).toMatch(/^storefront#\d+ \d{4}-\d\d-\d\d discovery Storefront fact$/m);
    const actor = { agent: "claude", session: "551be959-1111-2222-3333-444455556666" };
    expect(usageLines(ws.storefront)).toEqual([
      expect.objectContaining({
        ...actor,
        channel: "file-history",
        shown: [{ path: "src/a.ts", ids: [storefrontId] }],
      }),
    ]);
    expect(usageLines(ws.H)).toEqual([
      expect.objectContaining({
        ...actor,
        channel: "file-history",
        shown: [],
        empty: [],
        seen: [],
        cut: [],
      }),
    ]);
    const marker = fs.readFileSync(path.join(ws.home, "seen/551be959-main.seen"), "utf-8");
    expect(marker.split("\n")).toContain(storefrontFile);
    expect(read(storefrontFile).stdout).toBe("");

    seedMemory(ws.payments, [{ title: "Payments fact", filesRead: ["src/a.ts"] }]);
    const worktreeRead = read(path.join(ws.worktree, "src/a.ts"));
    expect(worktreeRead.status).toBe(0);
    const worktreeCtx = hookContext(worktreeRead);
    expect(worktreeCtx).toContain("History of src/a.ts");
    expect(worktreeCtx).toMatch(/^payments-api#\d+ .* Payments fact$/m);

    const scratchRead = read(path.join(ws.scratch, "a.ts"));
    expect([scratchRead.status, scratchRead.stdout]).toEqual([0, ""]);
    const untouched = withEnv({ CRANK_HOME: ws.home }, readUntouched);
    expect(untouched.find((r) => r.root === ws.scratch)?.sessions).toEqual([
      "551be959-1111-2222-3333-444455556666",
    ]);

    const freshHome = makeCrankHome();
    const usageFile = path.join(ws.storefront, ".crank/usage.jsonl");
    const usageBefore = fs.readFileSync(usageFile, "utf-8");
    const fromScratch = runHook(
      "src/hooks/post-read.ts",
      JSON.stringify(claudePostRead(ws.scratch, storefrontFile, TRANSCRIPT)),
      ws.scratch,
      { CRANK_HOME: freshHome },
    );
    expect([fromScratch.status, fromScratch.stdout]).toEqual([0, ""]);
    expect(fs.existsSync(path.join(freshHome, "untouched.json"))).toBe(false);
    expect(fs.readFileSync(usageFile, "utf-8")).toBe(usageBefore);

    const fromStorefront = (file: string, transcript: string) =>
      runHook(
        "src/hooks/post-read.ts",
        JSON.stringify(claudePostRead(ws.storefront, file, transcript)),
        ws.storefront,
        { CRANK_HOME: ws.home },
      );
    const payFile = path.join(ws.payments, "src/pay.ts");
    fs.writeFileSync(payFile, "export const pay = 1;\n");
    seedMemory(ws.storefront, [
      {
        title: "Cart calls pay",
        filesRead: ["src/a.ts"],
        refs: [
          { project: "payments-api", path: "src/pay.ts", kind: "read" },
          { project: "ghost", path: "src/g.ts", kind: "read" },
        ],
      },
    ]);
    const [payFactId] = seedMemory(ws.payments, [{ title: "Pay fact", filesRead: ["src/pay.ts"] }]);
    const paired = fromStorefront(storefrontFile, "/u/.claude/projects/-sf/7a0c0001.jsonl");
    expect(paired.status).toBe(0);
    const pairedCtx = hookContext(paired);
    expect(pairedCtx).toStartWith("History of src/a.ts (open one: `crank-mem get <id>`):\n#");
    expect(pairedCtx).toMatch(
      /\n\nHistory of payments-api\/src\/pay\.ts, paired with src\/a\.ts:\npayments-api#\d+ .* Pay fact$/,
    );
    expect(pairedCtx).not.toContain("History of ghost/");
    const sfMarker = fs.readFileSync(path.join(ws.home, "seen/7a0c0001-main.seen"), "utf-8");
    expect(sfMarker.split("\n")).toContain(storefrontFile);
    expect(sfMarker.split("\n")).not.toContain(payFile);
    expect(lastLine(ws.payments)).toMatchObject({
      channel: "file-history",
      shown: [{ path: "src/pay.ts", ids: [payFactId] }],
    });
    expect(lastLine(ws.storefront)).toMatchObject({ channel: "file-history" });
    expect((lastLine(ws.storefront)!.shown as { path: string }[]).map((e) => e.path)).toEqual([
      "src/a.ts",
    ]);
    const payRead = fromStorefront(payFile, "/u/.claude/projects/-sf/7a0c0001.jsonl");
    expect(hookContext(payRead)).toMatch(
      /^History of src\/pay\.ts \(open one: `crank-mem get <id>`\):.*\npayments-api#\d+ .* Pay fact$/m,
    );

    seedMemory(ws.payments, [
      {
        title: "Pay writes cart",
        filesRead: ["src/pay.ts"],
        refs: [{ project: "storefront", path: "src/a.ts", kind: "modified" }],
      },
    ]);
    const [frontId] = seedMemory(ws.storefront, [{ title: "Front fact", filesRead: ["src/a.ts"] }]);
    const back = fromStorefront(payFile, "/u/.claude/projects/-sf/7a0c0002.jsonl");
    const backPair = sectionOf(
      hookContext(back),
      "History of storefront/src/a.ts, paired with src/pay.ts:\n",
    );
    expect(backPair).toMatch(/^#\d+ .* Front fact$/m);

    const fresh = "/u/.claude/projects/-h/9d000001.jsonl";
    const paymentsFile = path.join(ws.payments, "src/a.ts");
    seedMarker(ws.storefront);
    const both = runHook(
      "src/hooks/post-read.ts",
      JSON.stringify(claudePostBash(ws.H, `cat ${storefrontFile} ${paymentsFile}`, fresh)),
      ws.H,
      { CRANK_HOME: ws.home },
    );
    const bothCtx = hookContext(both);
    expect(bothCtx.split("Excerpt of project `storefront`'s cerebrum.")).toHaveLength(2);
    expect(bothCtx).not.toContain("Excerpt of project `payments-api`");
    seedMarker(ws.payments);
    seedBullets(
      ws.payments,
      Array.from({ length: 9 }, (_, i) => ({
        kind: "memory",
        text: `**Item ${i}**: stored entry.`,
      })),
    );
    const next = runHook(
      "src/hooks/post-read.ts",
      JSON.stringify(claudePostRead(ws.H, paymentsFile, fresh)),
      ws.H,
      { CRANK_HOME: ws.home },
    );
    const nextCtx = hookContext(next);
    expect(nextCtx).toStartWith("Excerpt of project `payments-api`'s cerebrum.");
    expect(nextCtx).toContain("- payments-api#b2 ");
    expect(nextCtx).toContain("open one: crank-mem get payments-api#b<id>)");

    const lines = (cwd: string, args: string[]) =>
      runCli(cwd, ["search", ...args], sessionless(ws))
        .stdout.split("\n")
        .filter(Boolean);
    expect(fs.existsSync(memoryPath(ws.H))).toBe(false);
    expect(lines(ws.H, ["Pay fact", "--project", "payments-api"])).toEqual([
      expect.stringMatching(new RegExp(`^payments-api#${payFactId} .* Pay fact$`)),
    ]);
    expect(lastLine(ws.H)).toMatchObject({ channel: "search", query: "Pay fact", ids: [] });
    expect(lines(ws.H, ["Marker", "--project", "storefront"])).toEqual([
      expect.stringMatching(/^storefront#b1 /),
    ]);
    const got = runCli(ws.H, ["get", "storefront#b1"], sessionless(ws)).stdout.split("\n");
    expect(got[0]).toMatch(
      /^storefront#b1 \d{4}-\d{2}-\d{2} memory \*\*Marker\*\*: project storefront\.$/,
    );
    expect(got[1]).toBe("checked: 2026-01-02");

    const [homeId] = seedMemory(ws.H, [{ title: "Home only note", filesRead: ["src/h.ts"] }], {
      links: ["storefront"],
    });
    expect(lines(ws.H, ["Pay fact", "--project", "payments-api"])).toEqual([
      expect.stringMatching(new RegExp(`^payments-api#${payFactId} .* Pay fact$`)),
    ]);
    expect(lines(ws.H, ["Home only note", "--project", "H"])).toEqual([
      expect.stringMatching(new RegExp(`^#${homeId} .* Home only note$`)),
    ]);
    const nowhere = runCli(ws.H, ["search", "x", "--project", "nowhere"], sessionless(ws));
    expect(nowhere).toMatchObject({
      status: 1,
      stdout: "",
      stderr: "crank-mem: no project nowhere.\n",
    });
    const outside = runCli(os.tmpdir(), ["search", "x", "--project", "payments-api"], {
      CRANK_HOME: ws.home,
    });
    expect([outside.status, outside.stderr]).toEqual([
      1,
      "crank-mem: not initialized here — run `crank-mem init` first.\n",
    ]);

    const line = (prefix: string, id: number | undefined, title: string) =>
      expect.stringMatching(new RegExp(`^${prefix}#${id} .* ${title}$`));
    const fromStore = lines(ws.storefront, ["fact", "--file", "src/a.ts"]);
    expect(fromStore).toHaveLength(3);
    expect(fromStore).toEqual(
      expect.arrayContaining([
        line("", storefrontId, "Storefront fact"),
        line("", frontId, "Front fact"),
        line("payments-api", payFactId, "Pay fact"),
      ]),
    );
    const fromHome = lines(ws.H, ["fact", "--file", payFile]);
    expect(fromHome).toContainEqual(line("storefront", storefrontId, "Storefront fact"));
    expect(fromHome.filter((l) => l.startsWith("payments-api#"))).toEqual([]);
    expect(lastLine(ws.H)).toMatchObject({ channel: "search", file: "src/pay.ts" });
    const unowned = runCli(
      ws.H,
      ["search", "fact", "--file", path.join(ws.scratch, "a.ts")],
      sessionless(ws),
    );
    expect([unowned.status, unowned.stdout]).toEqual([0, ""]);
    expect(lines(ws.H, ["fact", "--project", "payments-api", "--file", storefrontFile])).toEqual([
      line("payments-api", payFactId, "Pay fact"),
    ]);
    const ownerOnly = lines(ws.H, ["fact", "--project", "storefront", "--file", storefrontFile]);
    expect(ownerOnly).toHaveLength(2);
    expect(ownerOnly).toEqual(
      expect.arrayContaining([
        line("storefront", storefrontId, "Storefront fact"),
        line("storefront", frontId, "Front fact"),
      ]),
    );

    const sessioned = { CRANK_HOME: ws.home, CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "sess-2" };
    expect(
      runCli(ws.H, ["search", "Pay fact", "--project", "payments-api"], sessioned).status,
    ).toBe(0);
    const asked = { session: "sess-2", channel: "search", query: "Pay fact", file: null };
    expect(lastLine(ws.payments)).toMatchObject({ ...asked, ids: [payFactId] });
    expect(lastLine(ws.H)).toMatchObject({ ...asked, ids: [] });

    fs.writeFileSync(paymentsFile, "export function charge() {}\n");
    const homeLines = usageLines(ws.H).length;
    const fromH = runCli(ws.H, ["outline", paymentsFile], sessionless(ws));
    expect(fromH.status).toBe(0);
    expect(fromH.stdout).toContain("charge");
    expect(lastLine(ws.payments)).toMatchObject({ channel: "outline", path: "src/a.ts" });
    expect(usageLines(ws.H)).toHaveLength(homeLines);
    const stores = [ws.H, ws.storefront, ws.payments];
    const usageText = () =>
      stores.map((r) => fs.readFileSync(path.join(r, ".crank/usage.jsonl"), "utf-8"));
    const textBefore = usageText();
    const scratchFile = path.join(ws.scratch, "a.ts");
    expect(runCli(ws.H, ["outline", scratchFile], sessionless(ws))).toEqual({
      status: 1,
      stdout: "",
      stderr: `crank-mem: ${scratchFile} is outside every installed project.\n`,
    });
    expect(usageText()).toEqual(textBefore);
    expect(fs.existsSync(path.join(ws.scratch, ".crank"))).toBe(false);
    expect(runCli(os.tmpdir(), ["outline", paymentsFile], sessionless(ws)).status).toBe(0);
    const unfolded = runCli(ws.H, ["unfold", paymentsFile, "charge"], sessionless(ws));
    expect(unfolded.status).toBe(0);
    expect(unfolded.stdout).toContain("export function charge");

    const worktreeFile = path.join(ws.worktree, "src/a.ts");
    fs.writeFileSync(worktreeFile, "export function refund() {}\n");
    const fromWorktree = runCli(ws.H, ["outline", worktreeFile], sessionless(ws));
    expect(fromWorktree.status).toBe(0);
    expect(fromWorktree.stdout).toContain("refund");
    expect(fromWorktree.stdout).not.toContain("charge");
    expect(lastLine(ws.payments)).toMatchObject({ channel: "outline", path: "src/a.ts" });
  }, 30_000);

  test("pair-reached history keeps 3 files and 5 lines each", () => {
    const ws = workspace();
    const storefrontFile = path.join(ws.storefront, "src/a.ts");
    const read = (transcript: string) =>
      runHook(
        "src/hooks/post-read.ts",
        JSON.stringify(claudePostRead(ws.storefront, storefrontFile, transcript)),
        ws.storefront,
        { CRANK_HOME: ws.home },
      );
    for (const n of [1, 2, 3, 4]) {
      seedMemory(ws.storefront, [
        {
          title: `Cites p${n}`,
          narrative: `Cites p${n} file`,
          filesRead: ["src/a.ts"],
          refs: [{ project: "payments-api", path: `src/p${n}.ts`, kind: "read" }],
        },
      ]);
      Bun.sleepSync(2);
    }
    const lines = (f: string, n: number) =>
      Array.from({ length: n }, (_, i) => ({
        title: `${f} fact ${i}`,
        narrative: `${f} words ${i}`,
        filesRead: [`src/${f}.ts`],
      }));
    seedMemory(ws.payments, [
      ...lines("p1", 1),
      ...lines("p2", 1),
      ...lines("p3", 1),
      ...lines("p4", 7),
    ]);
    const ctx = hookContext(read("/u/.claude/projects/-sf/7b000001.jsonl"));
    const pairHeaders = ctx
      .split("\n\n")
      .filter((s) => s.startsWith("History of payments-api/"))
      .map((s) => s.split("\n")[0]);
    expect(pairHeaders).toEqual(
      ["p4", "p3", "p2"].map((f) => `History of payments-api/src/${f}.ts, paired with src/a.ts:`),
    );
    const p4 = sectionOf(ctx, "History of payments-api/src/p4.ts")!;
    expect(p4.split("\n").slice(1)).toHaveLength(5);
    expect(
      p4
        .split("\n")
        .slice(1)
        .every((l) => /^payments-api#\d+ .* p4 fact \d$/.test(l)),
    ).toBe(true);

    const shared = { title: "Shared", narrative: "Same words" };
    const bFile = path.join(ws.storefront, "src/b.ts");
    fs.writeFileSync(bFile, "export const b = 1;\n");
    seedMemory(ws.storefront, [
      {
        ...shared,
        filesRead: ["src/b.ts"],
        refs: [
          { project: "payments-api", path: "src/q.ts", kind: "read" },
          { project: "H", path: "src/h.ts", kind: "read" },
        ],
      },
    ]);
    seedMemory(ws.H, [{ ...shared, filesRead: ["src/h.ts"] }]);
    const [, pairOnlyId] = seedMemory(ws.payments, [
      { ...shared, filesRead: ["src/q.ts"] },
      { title: "Pair only", narrative: "Only the pair", filesRead: ["src/q.ts"] },
    ]);
    const deduped = runHook(
      "src/hooks/post-read.ts",
      JSON.stringify(
        claudePostRead(ws.storefront, bFile, "/u/.claude/projects/-sf/7b000002.jsonl"),
      ),
      ws.storefront,
      { CRANK_HOME: ws.home },
    );
    const dedupedCtx = hookContext(deduped);
    const q = sectionOf(dedupedCtx, "History of payments-api/src/q.ts, paired with src/b.ts:\n")!;
    expect(q).toMatch(/^payments-api#\d+ .* Pair only$/m);
    expect(q).not.toContain("Shared");
    expect(dedupedCtx).not.toContain("History of H/");
    expect(lastLine(ws.payments)!.shown).toEqual([{ path: "src/q.ts", ids: [pairOnlyId] }]);
    expect(fs.existsSync(path.join(ws.H, ".crank/usage.jsonl"))).toBe(false);
  });

  test("history, own and pair-reached, stays within 1,536 bytes", () => {
    const ws = workspace();
    const storefrontFile = path.join(ws.storefront, "src/a.ts");
    const long = (f: string, i: number) => `${f}${i} `.padEnd(200, "x");
    const cite = (p: string) => [{ project: "payments-api", path: p, kind: "read" as const }];
    seedMemory(ws.storefront, [
      { title: long("a", 0), filesRead: ["src/a.ts"], refs: cite("src/old.ts") },
      ...[1, 2, 3].map((i) => ({ title: long("a", i), filesRead: ["src/a.ts"] })),
    ]);
    Bun.sleepSync(2);
    seedMemory(ws.storefront, [
      { title: long("a", 4), filesRead: ["src/a.ts"], refs: cite("src/new.ts") },
    ]);
    seedMemory(ws.payments, [
      ...[0, 1, 2, 3, 4].map((i) => ({ title: long("n", i), filesRead: ["src/new.ts"] })),
      { title: "Old short", filesRead: ["src/old.ts"] },
    ]);
    setMtime(storefrontFile, Date.now() - HOUR);
    const run = runHook(
      "src/hooks/post-read.ts",
      JSON.stringify(claudePostRead(ws.storefront, storefrontFile, TRANSCRIPT)),
      ws.storefront,
      { CRANK_HOME: ws.home },
    );
    const ctx = hookContext(run);
    expect(ctx).toStartWith("History of src/a.ts (open one: `crank-mem get <id>`):\n");
    expect(ctx).not.toContain("History of payments-api/");
    expect(Buffer.byteLength(ctx)).toBeLessThanOrEqual(1536);
    const payLines = usageLines(ws.payments).filter((l) => l.channel === "file-history");
    expect(payLines).toEqual([
      expect.objectContaining({ shown: [], cut: ["src/new.ts", "src/old.ts"] }),
    ]);
  });

  test("history plus an excerpt stays under 4,096 bytes", () => {
    const ws = workspace();
    seedBullets(
      ws.payments,
      Array.from({ length: 10 }, (_, i) => ({
        kind: "memory",
        text: `**Pad ${i}**: ${"y".repeat(600)}`,
        checkedDate: "2026-11-12",
      })),
    );
    const payFile = path.join(ws.payments, "src/a.ts");
    seedMemory(
      ws.payments,
      Array.from({ length: 7 }, (_, i) => ({
        title: `t${i} `.padEnd(200, "x"),
        filesRead: ["src/a.ts"],
      })),
    );
    const run = runHook(
      "src/hooks/post-read.ts",
      JSON.stringify(claudePostRead(ws.H, payFile, TRANSCRIPT)),
      ws.H,
      { CRANK_HOME: ws.home },
    );
    const ctx = hookContext(run);
    expect(Buffer.byteLength(ctx)).toBeLessThan(4096);
    expect(ctx).not.toContain("cerebrum.md");
    expect(ctx).not.toContain("grep");
    const [history, ...rest] = ctx.split("\n\nExcerpt of project `payments-api`'s cerebrum.");
    expect(history).toStartWith("History of src/a.ts (open one: `crank-mem get <id>`):\n");
    expect(Buffer.byteLength(history!)).toBeGreaterThan(1000);
    expect(rest).toHaveLength(1);
    expect(rest[0]).toContain("**Pad 9**");
  });

  test("post-read stays silent when another project's store cannot be read", () => {
    const ws = workspace();
    const storefrontFile = path.join(ws.storefront, "src/a.ts");
    const read = () =>
      runHook(
        "src/hooks/post-read.ts",
        JSON.stringify(claudePostRead(ws.H, storefrontFile, TRANSCRIPT)),
        ws.H,
        { CRANK_HOME: makeCrankHome() },
      );

    seedMarker(ws.storefront);
    plantMemory(ws.storefront, "unreadable");
    const garbage = read();
    expect([garbage.status, garbage.stderr]).toEqual([0, ""]);
    expect(garbage.stdout).not.toContain("History of");
    expect(garbage.stdout).not.toContain("Excerpt of");

    const db = memoryPath(ws.storefront);
    fs.rmSync(db);
    seedMemory(ws.storefront, [{ title: "Hidden fact", filesRead: ["src/a.ts"] }]);
    seedMarker(ws.storefront);
    fs.chmodSync(db, 0o000);
    try {
      const locked = read();
      expect([locked.status, locked.stderr]).toEqual([0, ""]);
      expect(locked.stdout).not.toContain("History of");
      expect(locked.stdout).not.toContain("Excerpt of");
    } finally {
      fs.chmodSync(db, 0o644);
    }
  });

  test("another project's excerpt resolves a citation of a project it links", () => {
    const ws = workspace();
    seedMemory(ws.payments, [], { links: ["storefront"] });
    sessionStart(ws, ws.storefront);
    const date = localDate(Date.now());
    const text = "**Front**: see `storefront/src/a.ts`.";
    seedBullets(ws.payments, [{ kind: "memory", text, checkedDate: date }]);
    const bullet = `- ${text} (${date})`;
    gitCommit(ws.storefront, "base");
    commitLaterChange(ws.storefront, "src/a.ts");
    const codeDb = path.join(ws.storefront, ".crank/code.db");
    const before = fs.readFileSync(codeDb);

    const run = runHook(
      "src/hooks/post-read.ts",
      JSON.stringify(claudePostRead(ws.H, path.join(ws.payments, "src/a.ts"), TRANSCRIPT)),
      ws.H,
      { CRANK_HOME: ws.home },
    );
    expect(run.status).toBe(0);
    const ctx = hookContext(run);
    expect(sectionOf(ctx, "Excerpt of")).toBeDefined();
    expect(ctx).toContain(
      `${bullet} [cited file modified since this note; check: storefront/src/a.ts]`,
    );
    expect(ctx).not.toContain("[cited file missing");
    expect(fs.readFileSync(codeDb)).toEqual(before);
  });

  test("another project's excerpt carries no user preference of the reader", () => {
    const ws = workspace();
    seedMarker(ws.payments);
    seedPreferences(ws.home, [{ text: "Always answer in French" }]);
    const run = runHook(
      "src/hooks/post-read.ts",
      JSON.stringify(claudePostRead(ws.H, path.join(ws.payments, "src/a.ts"), TRANSCRIPT)),
      ws.H,
      { CRANK_HOME: ws.home },
    );
    const ctx = hookContext(run);
    expect(sectionOf(ctx, "Excerpt of")).toBeDefined();
    expect(ctx).toContain("Excerpt of project `payments-api`'s cerebrum.");
    expect(ctx).not.toContain("Always answer in French");
    expect(ctx).not.toContain("### User Preferences");
  });

  test("search waits at most the linked wait on a linked project's busy code.db", () => {
    const ws = workspace();
    seedMemory(ws.H, [], { links: ["payments-api"] });
    sessionStart(ws, ws.payments);
    const timed = () => {
      const t = performance.now();
      expect(runCli(ws.H, ["search", "src/a.ts"], sessionless(ws)).status).toBe(0);
      return performance.now() - t;
    };
    const unheld = timed();
    const release = holdCodeDb(ws.payments, { exclusive: true });
    try {
      expect(timed() - unheld).toBeLessThan(600);
    } finally {
      release();
    }
  });

  test("session start waits at most the short wait on a cited linked project's busy code.db", () => {
    const ws = workspace();
    seedMemory(ws.H, [], { links: ["payments-api"] });
    sessionStart(ws, ws.payments);
    seedBullets(ws.H, [{ kind: "memory", text: "**Linked**: see `payments-api/src/a.ts`." }]);
    const timed = () => {
      const t = performance.now();
      sessionStart(ws, ws.H);
      return performance.now() - t;
    };
    const unheld = timed();
    const release = holdCodeDb(ws.payments, { exclusive: true });
    try {
      expect(timed() - unheld).toBeLessThan(600);
    } finally {
      release();
    }
  });

  test("post-read waits at most the short wait on the read file's project's busy code.db", () => {
    const ws = workspace();
    sessionStart(ws, ws.payments);
    seedMemory(ws.payments, [{ title: "Pay fact", filesRead: ["src/a.ts"] }]);
    seedBullets(ws.payments, [{ kind: "memory", text: "**Pay**: see `src/a.ts`." }]);
    const timed = (stem: string) => {
      const t = performance.now();
      const run = runHook(
        "src/hooks/post-read.ts",
        JSON.stringify(
          claudePostRead(
            ws.H,
            path.join(ws.payments, "src/a.ts"),
            `/u/.claude/projects/-proj/${stem}.jsonl`,
          ),
        ),
        ws.H,
        { CRANK_HOME: ws.home },
      );
      const elapsed = performance.now() - t;
      expect(run.status).toBe(0);
      expect(hookContext(run)).toContain("Excerpt of project `payments-api`'s cerebrum.");
      return elapsed;
    };
    const unheld = timed("551be959");
    const release = holdCodeDb(ws.payments, { exclusive: true });
    try {
      expect(timed("661be959") - unheld).toBeLessThan(800);
    } finally {
      release();
    }
  });

  test("post-read waits the full default on its own project's busy code.db", () => {
    const ws = workspace();
    sessionStart(ws, ws.H);
    const timed = (stem: string) => {
      const t = performance.now();
      const run = runHook(
        "src/hooks/post-read.ts",
        JSON.stringify(
          claudePostRead(
            ws.H,
            path.join(ws.H, "src/h.ts"),
            `/u/.claude/projects/-proj/${stem}.jsonl`,
          ),
        ),
        ws.H,
        { CRANK_HOME: ws.home },
      );
      const elapsed = performance.now() - t;
      expect(run.status).toBe(0);
      return elapsed;
    };
    const unheld = timed("551be959");
    const release = holdCodeDb(ws.H, { exclusive: true });
    try {
      expect(timed("661be959") - unheld).toBeGreaterThan(700);
    } finally {
      release();
    }
  });

  test("search reads the stores this store links, never the stores that link it", () => {
    const ws = workspace();
    const title = "Zanzibar quokka ledger";
    seedMemory(ws.H, []);
    seedMemory(ws.payments, [{ title }], { links: ["H"] });
    const search = (args: string[]) => runCli(ws.H, ["search", ...args, title], sessionless(ws));
    const plain = search([]);
    expect(plain.status).toBe(0);
    expect(plain.stdout).not.toContain(title);
    expect(search(["--project", "payments-api"]).stdout).toContain(title);
  });

  test("--type text reads the text of the stores this store links, never of a store that links it, and skips a linked store whose switch is off", () => {
    const ws = workspace();
    seedMemory(ws.H, [], { links: ["storefront"] });
    seedMemory(ws.payments, [], { links: ["H"] });
    seedSessionText(ws.H, [{ id: "home", text: "[USER]\nzanzibar from home" }]);
    seedSessionText(ws.storefront, [{ id: "front", text: "[USER]\nzanzibar from storefront" }]);
    seedSessionText(ws.payments, [{ id: "pay", text: "[USER]\nzanzibar from payments" }]);
    const search = () =>
      runCli(ws.H, ["search", "--type", "text", "zanzibar"], sessionless(ws)).stdout;

    const both = search();
    expect(both).toMatch(/^#t1 \S+ .*home$/m);
    expect(both).toMatch(/^storefront#t1 \S+ .*storefront$/m);
    expect(both).not.toContain("payments");

    expect(runCli(ws.storefront, ["session-text", "off"], sessionless(ws)).status).toBe(0);
    const homeOnly = search();
    expect(homeOnly).toMatch(/^#t1 \S+ .*home$/m);
    expect(homeOnly).not.toContain("storefront");
  });

  test("stats counts cited paths as the excerpt tags them, with and without the store", () => {
    const ws = workspace();
    seedMemory(ws.H, [], { links: ["payments-api"] });
    sessionStart(ws, ws.payments);
    fs.mkdirSync(path.join(ws.H, "lib/deep"), { recursive: true });
    fs.writeFileSync(path.join(ws.H, "lib/deep/widget.ts"), "export const widget = 1;\n");
    const bullet = (text: string) => ({ kind: "memory" as const, text });
    const held = [
      bullet("**Linked**: see `payments-api/src/a.ts`."),
      bullet("**Suffix**: see `deep/widget.ts`."),
      bullet("**Gone**: see `src/gone.ts`."),
    ];
    seedBullets(ws.H, held);
    const tags = () => sessionStart(ws, ws.H).match(/\[cited file[^\]]*\]/g);
    const stats = (root: string) => {
      const run = runCli(root, ["stats"], { CRANK_HOME: ws.home });
      expect(run.status).toBe(0);
      return run.stdout;
    };

    expect(tags()).toEqual(["[cited file missing: src/gone.ts]"]);
    expect(stats(ws.H)).toContain("cited paths:      2 of 3 exist\n");

    // Without the store there is no bullet to tag or count, and stats prints no cerebrum row.
    const db = memoryPath(ws.H);
    for (const f of [db, `${db}-wal`, `${db}-shm`]) fs.rmSync(f, { force: true });
    expect(sessionStart(ws, ws.H)).not.toContain("**Linked**");
    expect(tags()).toBeNull();
    expect(stats(ws.H)).not.toMatch(/^ {2}cerebrum/m);

    seedMemory(ws.H, [], { links: ["payments-api"] });
    seedBullets(ws.H, [...held, bullet("**Linked gone**: see `payments-api/src/none.ts`.")]);
    expect(stats(ws.H)).toContain("cited paths:      2 of 4 exist\n");

    // A store prints the row even when its bullets cite nothing.
    seedBullets(ws.payments, [bullet("**Marker**: project payments-api.")]);
    expect(stats(ws.payments)).toContain("cited paths:      none cited\n");
  });
});
