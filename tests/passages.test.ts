import { describe, expect, test } from "bun:test";
import { cutPassages, PASSAGE_CHARS } from "../src/daemon/passages.ts";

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
