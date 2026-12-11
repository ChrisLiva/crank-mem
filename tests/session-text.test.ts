import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { CRANK_DIR } from "../src/hooks/lib/config.ts";
import type { Position } from "../src/hooks/lib/memory.ts";
import {
  REPO_ROOT,
  appendRecords,
  cleanup,
  digestProject,
  readSessionText,
  runCli,
  seedMemory,
  tempDir,
  temps,
} from "./helpers.ts";
import { FIXTURE, fakeClaude, journey, laterRecords, rerun, stop } from "./fake-claude.ts";
import { okStream } from "./fixtures/claude-scenarios.ts";
import { SAMPLE_DIGEST } from "./fixtures/digest-output.ts";

const PROSE = fs.readFileSync(path.join(REPO_ROOT, "tests/fixtures/transcript.prose.txt"), "utf8");

afterEach(cleanup);

const pos = (nn: number): Position => {
  const s = String(nn).padStart(2, "0");
  return { uuid: `u${s}`, timestamp: `2026-01-02T03:04:${s}.000Z` };
};

const localConfig = (root: string) => path.join(root, CRANK_DIR, "config.local.json");

/** Records `stem` as digested through `next`, its transcript the fixture's copy unless `transcript` names one. */
function digested(root: string, stem: string, next: Position, transcript?: string): string {
  let file = transcript;
  if (file === undefined) {
    file = path.join(tempDir("crank-text-"), `${stem}.jsonl`);
    fs.copyFileSync(FIXTURE, file);
  }
  seedMemory(root, [{ title: stem }], { session: stem, next, transcriptPath: file });
  return file;
}

/** A transcript of one user record per entry, written to a temp `s1.jsonl`. */
function transcriptWith(records: { uuid: string; ts: string; text: string }[]): string {
  const file = path.join(tempDir("crank-text-"), "s1.jsonl");
  fs.writeFileSync(
    file,
    records
      .map((r) =>
        JSON.stringify({
          type: "user",
          uuid: r.uuid,
          timestamp: r.ts,
          message: { role: "user", content: r.text },
        }),
      )
      .join("\n") + "\n",
  );
  return file;
}

const at = (uuid: string, ss: string) => ({ uuid, timestamp: `2026-01-02T03:04:${ss}.000Z` });

const textJob = (root: string, ...flags: string[]) => runCli(root, ["text-job", root, ...flags]);

describe("text-job", () => {
  test("back-fills a digested session whose transcript remains, once", () => {
    const root = digestProject({}, temps);
    digested(root, "s1", pos(29));
    const first = textJob(root);
    expect(first.status).toBe(0);
    expect(first.stdout).toBe("");
    const kept = readSessionText(root);
    expect(kept?.deltas.length).toBe(1);
    expect(kept?.deltas[0]).toMatchObject({
      session_id: "s1",
      source: "backfill",
      start_uuid: null,
      end_uuid: "u29",
      digest_id: null,
      text: PROSE,
    });
    expect(kept?.coverage).toMatchObject([
      { session_id: "s1", through_uuid: "u29", outcome: "kept" },
    ]);
    expect(textJob(root).status).toBe(0);
    expect(readSessionText(root)).toEqual(kept);
  });

  test("a partly digested session is filled to its digested position, and the next digest continues the chain", () => {
    const root = digestProject({}, temps);
    const j = journey(root, [{ lines: okStream(SAMPLE_DIGEST) }], { skipJob: true });
    digested(root, "s1", pos(19), j.transcript);
    expect(textJob(root).status).toBe(0);
    expect(readSessionText(root)?.deltas[0]?.text).toBe(PROSE.slice(0, 4613));

    const later = laterRecords();
    appendRecords(j.transcript, later.records);
    stop(j);
    expect(rerun(j).status).toBe(0);
    const kept = readSessionText(root);
    expect(kept?.deltas.length).toBe(2);
    expect(kept?.deltas[1]).toMatchObject({
      source: "digest",
      start_uuid: "u19",
      text: PROSE.slice(4615) + "\n\n" + later.text,
    });
  });

  test("a session whose transcript is gone gets no text and no file", () => {
    const root = digestProject({}, temps);
    digested(root, "s1", pos(29), "/nonexistent/s1.jsonl");
    expect(textJob(root).status).toBe(0);
    expect(readSessionText(root)).toBeNull();
  });

  test("a stretch the transcript does not hold is marked unreachable once", () => {
    const root = digestProject({}, temps);
    digested(root, "s1", { uuid: "gone", timestamp: "2026-01-02T03:05:00.000Z" });
    expect(textJob(root).status).toBe(0);
    const kept = readSessionText(root);
    expect(kept?.deltas).toEqual([]);
    expect(kept?.coverage).toMatchObject([
      { session_id: "s1", through_uuid: "gone", outcome: "unreachable" },
    ]);
    expect(textJob(root).status).toBe(0);
    expect(readSessionText(root)).toEqual(kept);
  });

  test("each run fills at least one session, then stops past --budget-ms", () => {
    const root = digestProject({}, temps);
    digested(root, "s1", pos(29));
    digested(root, "s2", pos(29));
    expect(textJob(root, "--budget-ms", "1").status).toBe(0);
    expect(readSessionText(root)?.deltas.map((d) => d.session_id)).toEqual(["s1"]);
    expect(textJob(root, "--budget-ms", "1").status).toBe(0);
    expect(readSessionText(root)?.deltas.map((d) => d.session_id)).toEqual(["s1", "s2"]);
  });

  test.each([
    ["digests off", {}],
    ["session text off", { digest: true, session_text: false }],
  ])("with %s, text-job writes nothing", (_, local) => {
    const root = digestProject({}, temps);
    fs.writeFileSync(localConfig(root), JSON.stringify(local));
    digested(root, "s1", pos(29));
    expect(textJob(root).status).toBe(0);
    expect(readSessionText(root)).toBeNull();
  });

  test("coverage ahead of a restored memory.db is not refilled", () => {
    const root = digestProject({}, temps);
    digested(root, "s1", pos(29));
    expect(textJob(root).status).toBe(0);
    for (const suffix of ["", "-wal", "-shm"])
      fs.rmSync(path.join(root, CRANK_DIR, `memory.db${suffix}`), { force: true });
    digested(root, "s1", pos(19));
    expect(textJob(root).status).toBe(0);
    const kept = readSessionText(root);
    expect(kept?.deltas.length).toBe(1);
    expect(kept?.coverage).toMatchObject([{ session_id: "s1", through_uuid: "u29" }]);
  });

  test("a back-fill continues from a stored coverage row", () => {
    const root = digestProject({}, temps);
    const file = digested(root, "s1", pos(19));
    expect(textJob(root).status).toBe(0);
    seedMemory(root, [{ title: "b" }], { session: "s1", next: pos(29), transcriptPath: file });
    expect(textJob(root).status).toBe(0);
    const kept = readSessionText(root);
    expect(
      kept?.deltas.map((d) => [d.source, d.start_uuid, d.end_uuid, String(d.text).length]),
    ).toEqual([
      ["backfill", null, "u19", 4613],
      ["backfill", "u19", "u29", 108],
    ]);
    expect(textJob(root).status).toBe(0);
    expect(readSessionText(root)).toEqual(kept);
  });

  test("a session digested past its covered record at the same timestamp is filled", () => {
    const root = digestProject({}, temps);
    const file = transcriptWith([
      { uuid: "a1", ts: "2026-01-02T03:04:01.000Z", text: "first" },
      { uuid: "a2", ts: "2026-01-02T03:04:02.000Z", text: "second" },
      { uuid: "a3", ts: "2026-01-02T03:04:02.000Z", text: "third" },
    ]);
    digested(root, "s1", at("a2", "02"), file);
    expect(textJob(root).status).toBe(0);
    seedMemory(root, [{ title: "b" }], {
      session: "s1",
      next: at("a3", "02"),
      transcriptPath: file,
    });
    expect(textJob(root).status).toBe(0);
    expect(readSessionText(root)?.deltas[1]).toMatchObject({
      start_uuid: "a2",
      end_uuid: "a3",
      text: "[USER]\nthird",
    });
  });

  test("coverage ahead of memory.db in record order is never moved back, even when timestamps run backward", () => {
    const root = digestProject({}, temps);
    const file = transcriptWith([
      { uuid: "a1", ts: "2026-01-02T03:04:01.000Z", text: "first" },
      { uuid: "a2", ts: "2026-01-02T03:04:09.000Z", text: "second" },
      { uuid: "a3", ts: "2026-01-02T03:04:05.000Z", text: "third" },
    ]);
    digested(root, "s1", at("a3", "05"), file);
    expect(textJob(root).status).toBe(0);
    const kept = readSessionText(root);
    expect(kept?.coverage).toMatchObject([
      { session_id: "s1", through_uuid: "a3", outcome: "kept" },
    ]);
    for (const suffix of ["", "-wal", "-shm"])
      fs.rmSync(path.join(root, CRANK_DIR, `memory.db${suffix}`), { force: true });
    digested(root, "s1", at("a2", "09"), file);
    const job = textJob(root);
    expect(job.status).toBe(1);
    expect(job.stderr).toContain("coverage is past the digested position");
    expect(readSessionText(root)).toEqual(kept);
  });

  test("a transcript text-job cannot read is not due", () => {
    const root = digestProject({}, temps);
    const file = digested(root, "s1", pos(29));
    fs.chmodSync(file, 0o000);
    try {
      expect(textJob(root).status).toBe(0);
      expect(readSessionText(root)).toBeNull();
    } finally {
      fs.chmodSync(file, 0o644);
    }
  });

  test("it makes no model call", () => {
    const root = digestProject({}, temps);
    digested(root, "s1", pos(29));
    const fake = fakeClaude(path.join(tempDir("crank-fake-"), "bin"), [
      { lines: okStream(SAMPLE_DIGEST) },
    ]);
    expect(runCli(root, ["text-job", root], fake.env).status).toBe(0);
    expect(readSessionText(root)?.deltas.length).toBe(1);
    expect(fake.calls()).toEqual([]);
  });
});
