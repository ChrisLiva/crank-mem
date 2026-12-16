import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  cutIsCurrent,
  cutPassages,
  passageById,
  PASSAGE_CHARS,
  searchPassages,
  type PassageHit,
} from "../src/daemon/passages.ts";
import { openTextForWrite, readCoverage, readText } from "../src/daemon/text-store.ts";
import {
  cleanup,
  held,
  plantOldSessionText,
  plantPassageSize,
  readSessionText,
  seedSessionText,
  sessionTextBytes,
  tempDir,
} from "./helpers.ts";

afterEach(cleanup);

describe("cutPassages", () => {
  test("a passage ends before a block start, and the passages join back to the text", () => {
    const text = ["[USER]\nabcdefgh", "[USER]\nx\n\nyz", "[ASSISTANT]\nend"].join("\n\n");

    const passages = cutPassages(text, 30);

    // The blank line inside the second block ends at 27, later than the block start at 17.
    expect(passages).toEqual(["[USER]\nabcdefgh\n\n", "[USER]\nx\n\nyz\n\n[ASSISTANT]\nend"]);
    expect(passages.join("")).toBe(text);
  });

  test("a block longer than a passage is cut at a blank line, then a line end, then the limit", () => {
    expect(cutPassages("abcd\n\nef\ngh", 10)).toEqual(["abcd\n\n", "ef\ngh"]);
    expect(cutPassages("abcdefg\nhijkl", 10)).toEqual(["abcdefg\n", "hijkl"]);
    expect(cutPassages("abcdefghijklmno", 10)).toEqual(["abcdefghij", "klmno"]);
    // A line end in the first half of the window is not a cut point.
    expect(cutPassages("ab\ncdefghijklmnop", 10)).toEqual(["ab\ncdefghi", "jklmnop"]);
  });

  test("a text of one passage or none is cut into one passage or none", () => {
    expect(cutPassages("")).toEqual([]);
    expect(cutPassages("short")).toEqual(["short"]);
    expect(cutPassages("a".repeat(10), 10)).toEqual(["a".repeat(10)]);
  });

  test("a cut at the limit never splits a surrogate pair", () => {
    const text = "a".repeat(PASSAGE_CHARS - 1) + "😀" + "b".repeat(10);

    const passages = cutPassages(text);

    expect(passages).toEqual(["a".repeat(PASSAGE_CHARS - 1), "😀" + "b".repeat(10)]);
    for (const p of passages) expect(Buffer.from(p, "utf8").toString("utf8")).toBe(p);

    const emoji = "😀".repeat(30);
    const odd = cutPassages(emoji, 7);
    expect(odd.join("")).toBe(emoji);
    for (const p of odd) {
      expect(p.length).toBeLessThanOrEqual(7);
      expect(Buffer.from(p, "utf8").toString("utf8")).toBe(p);
    }
  });
});

function storeRoot(): string {
  const root = tempDir("crank-passages-");
  fs.mkdirSync(path.join(root, ".crank"));
  return root;
}

/** About `chars` characters of filler with `word` at `at`. */
function filler(chars: number, words: Record<number, string> = {}): string {
  const out = "lorem ipsum ".repeat(Math.ceil(chars / 12)).slice(0, chars);
  return Object.entries(words).reduce(
    (text, [at, word]) =>
      text.slice(0, Number(at)) + ` ${word} ` + text.slice(Number(at) + word.length + 2),
    out,
  );
}

function search(root: string, text: string, sinceMs: number | null = null): PassageHit[] {
  const read = readText(root, (db) => searchPassages(db, { text, sinceMs, limit: 10 }));
  if (read.status !== "open") throw new Error(read.status);
  return read.value;
}

describe("stored passages", () => {
  test("a kept stretch is found by its words, one hit per session, and its passages walk back to the stored text", () => {
    const root = storeRoot();
    const a = filler(4000, { 2000: "zanzibar" });
    const b = filler(3500, { 200: "zanzibar", 2600: "zanzibar" });
    seedSessionText(root, [
      { id: "a", text: a },
      { id: "b", text: b },
    ]);

    const hits = search(root, "zanzibar");

    expect(hits.map((h) => h.sessionId).sort()).toEqual(["a", "b"]);
    const hitA = hits.find((h) => h.sessionId === "a")!;
    expect(hitA.preview).toMatch(/^[^\n]{1,160}$/);
    expect(hitA.preview).toContain("zanzibar");
    const read = readText(root, (db) => {
      const first = passageById(db, hitA.id)!;
      expect(first.text).toContain("zanzibar");
      const before: string[] = [];
      for (let p = first; p.before !== null;) {
        p = passageById(db, p.before)!;
        before.unshift(p.text);
      }
      const after: string[] = [];
      for (let p = first; p.after !== null;) {
        p = passageById(db, p.after)!;
        after.push(p.text);
      }
      expect(first.position).toBe(before.length + 1);
      expect(first.of).toBe(before.length + 1 + after.length);
      return [...before, first.text, ...after].join("");
    });
    expect(read).toEqual({ status: "open", value: a });
    expect(readText(root, (db) => passageById(db, 1_000_000))).toEqual({
      status: "open",
      value: null,
    });
  });

  test("a word matches by its stem, since narrows by the conversation's date, and nothing matches nothing", () => {
    const root = storeRoot();
    seedSessionText(root, [
      { id: "old", text: "the dog barks loudly", endTs: "2026-01-01T00:00:00.000Z" },
      { id: "new", text: "the dog barks again", endTs: "2026-03-01T00:00:00.000Z" },
    ]);

    expect(search(root, "barking").map((h) => h.sessionId)).toEqual(["new", "old"]);
    expect(
      search(root, "barking", Date.parse("2026-02-01T00:00:00.000Z")).map((h) => h.sessionId),
    ).toEqual(["new"]);
    expect(search(root, "unicorn")).toEqual([]);
    expect(search(root, " ")).toEqual([]);
    expect(search(root, "")).toEqual([]);
  });

  test("when no passage holds every word, a passage holding any is found", () => {
    const root = storeRoot();
    seedSessionText(root, [{ id: "a", text: "a zebra stands here" }]);

    expect(search(root, "zebra giraffe").map((h) => h.sessionId)).toEqual(["a"]);
  });

  test("a stretch whose end is already stored adds no passage", () => {
    const root = storeRoot();
    const text = filler(4000);
    const at = (n: number) => ({ uuid: `u${n}`, timestamp: `2026-01-02T03:04:0${n}.000Z` });
    const opened = openTextForWrite(root);
    if (opened.status !== "open") throw new Error(opened.status);
    const ofFirst = () => {
      const hit = search(root, "lorem")[0]!;
      const read = readText(root, (db) => passageById(db, hit.id)!.of);
      return read.status === "open" ? read.value : read.status;
    };
    try {
      opened.store.keep({ sessionId: "s", from: null, to: at(9) }, text, null);
      expect(ofFirst()).toBe(3);
      opened.store.mark({ sessionId: "s", from: at(9), to: at(8) }, "skipped");
      expect(opened.store.keep({ sessionId: "s", from: at(8), to: at(9) }, text, null)).toBe(
        "written",
      );
    } finally {
      opened.store.close();
    }
    expect(ofFirst()).toBe(3);
  });

  test("the text reads missing before any write and off while the switch is off", () => {
    const root = storeRoot();
    expect(readText(root, () => 1)).toEqual({ status: "missing" });

    seedSessionText(root, [{ id: "a", text: "words" }]);
    expect(readText(root, () => 1)).toEqual({ status: "open", value: 1 });
    expect(readText(root, cutIsCurrent)).toEqual({ status: "open", value: true });

    fs.writeFileSync(path.join(root, ".crank", "config.local.json"), '{ "session_text": false }');
    expect(readText(root, () => 1)).toEqual({ status: "off" });
  });
});

describe("an older session text file", () => {
  test("reads older for passages and open for coverage, and a write open cuts its text", () => {
    const root = storeRoot();
    plantOldSessionText(root, [
      { id: "a", text: filler(3000, { 100: "zanzibar" }) },
      { id: "b", text: "a quiet note" },
    ]);
    const before = readSessionText(root)!.deltas;

    expect(readText(root, () => 1)).toEqual({ status: "older" });
    const coverage = readCoverage(root);
    expect(coverage.status).toBe("open");
    expect(coverage.status === "open" && [...coverage.value.keys()].sort()).toEqual(["a", "b"]);

    const opened = openTextForWrite(root);
    expect(opened.status).toBe("open");
    if (opened.status === "open") opened.store.close();

    expect(search(root, "zanzibar").map((h) => h.sessionId)).toEqual(["a"]);
    expect(readSessionText(root)!.deltas).toEqual(before);
  });

  test("a file cut at another size is re-cut on the next write open, and an old handle names nothing", () => {
    const root = storeRoot();
    seedSessionText(root, [{ id: "a", text: filler(4000, { 2000: "zanzibar" }) }]);
    const old = readText(root, (db) => {
      const hit = searchPassages(db, { text: "zanzibar", sinceMs: null, limit: 10 })[0]!;
      let last = passageById(db, hit.id)!;
      let highest = last.id;
      while (last.after !== null) {
        last = passageById(db, last.after)!;
        highest = Math.max(highest, last.id);
      }
      return { id: hit.id, highest };
    });
    if (old.status !== "open") throw new Error(old.status);

    plantPassageSize(root, 999);
    expect(readText(root, cutIsCurrent)).toEqual({ status: "open", value: false });
    const opened = openTextForWrite(root);
    if (opened.status !== "open") throw new Error(opened.status);
    opened.store.close();

    expect(readText(root, (db) => passageById(db, old.value.id))).toEqual({
      status: "open",
      value: null,
    });
    const again = search(root, "zanzibar");
    expect(again.map((h) => h.sessionId)).toEqual(["a"]);
    expect(again[0]!.id).toBeGreaterThan(old.value.highest);
  });
});

describe("purge", () => {
  test("purge and compact leave no passage, no index term and none of the text's bytes", () => {
    const root = storeRoot();
    seedSessionText(root, [{ id: "s1", text: filler(9500, { 4000: "zyqvantaplex" }) }]);
    expect(search(root, "zyqvantaplex").map((h) => h.sessionId)).toEqual(["s1"]);
    expect(sessionTextBytes(root).includes("zyqvanta")).toBe(true);

    const opened = openTextForWrite(root);
    if (opened.status !== "open") throw new Error(opened.status);
    try {
      opened.store.purge(
        held([
          {
            id: "s1",
            transcriptPath: "/t/s1.jsonl",
            position: { uuid: "end-s1", timestamp: "2026-01-02T03:04:05.000Z" },
          },
        ]),
      );
      opened.store.compact();
    } finally {
      opened.store.close();
    }

    expect(search(root, "zyqvantaplex")).toEqual([]);
    expect(sessionTextBytes(root).includes("zyqvanta")).toBe(false);
  });
});
