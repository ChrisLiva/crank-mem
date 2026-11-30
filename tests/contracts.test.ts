import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { runCli, seedMemory } from "./helpers.ts";
import { consumerLine, rpcProject } from "./fixtures/rpc-project.ts";

/** The 1-based line of the first line of `rel` equal to `text`. */
function lineOf(root: string, rel: string, text: string): number {
  const lines = fs.readFileSync(path.join(root, rel), "utf-8").split("\n");
  const at = lines.indexOf(text);
  expect(at).toBeGreaterThanOrEqual(0);
  return at + 1;
}

const scan = (root: string) => {
  const run = runCli(root, ["scan"]);
  expect(run.status).toBe(0);
};

describe("an rpc's provider lists the lines that consume it", () => {
  test("callers and impact print the consumer block for the one provider, and two providers print none", () => {
    const root = rpcProject();
    scan(root);
    const dndLine = lineOf(root, "web/src/queries.ts", consumerLine("DndSpellService"));
    const nimbleLine = lineOf(root, "web/src/queries.ts", consumerLine("NimbleSpellService"));

    const dnd = runCli(root, ["callers", "api/dnd_spell.go", "dndSpellServer.ListSpells"]);
    expect(dnd.status).toBe(0);
    expect(dnd.stdout).toContain(
      `0 call sites in 0 files.\nConsumers:\nweb/src/queries.ts:${dndLine} dndSpells\nWider:`,
    );
    expect(dnd.stdout).not.toContain(`queries.ts:${nimbleLine}`);
    expect(dnd.stdout).not.toContain("wire");

    const nimble = runCli(root, ["callers", "api/nimble_spell.go", "nimbleSpellServer.ListSpells"]);
    expect(nimble.stdout).toContain(`Consumers:\nweb/src/queries.ts:${nimbleLine} nimbleSpells\n`);

    // A test file's method is no provider and lists no consumers.
    const test = runCli(root, ["callers", "api/auth_test.go", "authServer.ListSpells"]);
    expect(test.status).toBe(0);
    expect(test.stdout).not.toContain("Consumers:");

    const impact = runCli(root, ["impact", "api/dnd_spell.go"]);
    expect(impact.status).toBe(0);
    expect(impact.stdout).toContain(
      `dndSpellServer.ListSpells  api/dnd_spell.go:7\nConsumers:\nweb/src/queries.ts:${dndLine} dndSpells\n`,
    );
    const byName = runCli(root, ["impact", "api/dnd_spell.go", "dndSpellServer.ListSpells"]);
    expect(byName.stdout).toContain(`Consumers:\nweb/src/queries.ts:${dndLine} dndSpells\n`);

    // The graph list passes weight between the provider and its consumer file, in either direction.
    const [consumerRow, providerRow] = seedMemory(root, [
      {
        title: "Spell queries rework",
        narrative: "Reworked the spellbook list.",
        filesRead: ["web/src/queries.ts"],
      },
      { title: "Spell server tuning", narrative: "Tuned paging.", filesRead: ["api/dnd_spell.go"] },
    ]);
    const ranked = (query: string, id: number | undefined) =>
      runCli(root, ["search", query], { CLAUDECODE: "" })
        .stdout.split("\n")
        .some((l) => l.startsWith(`#${id} `));
    expect(ranked("api/dnd_spell.go", consumerRow)).toBe(true);
    expect(ranked("web/src/queries.ts", providerRow)).toBe(true);

    // A second non-test file serving the dnd rpc leaves two candidates: unresolved.
    fs.writeFileSync(
      path.join(root, "api/dnd_spell_alt.go"),
      fs
        .readFileSync(path.join(root, "api/dnd_spell.go"), "utf-8")
        .replace("dndSpellServer", "altDndSpellServer"),
    );
    scan(root);
    for (const [file, symbol] of [
      ["api/dnd_spell.go", "dndSpellServer.ListSpells"],
      ["api/dnd_spell_alt.go", "altDndSpellServer.ListSpells"],
    ] as const) {
      expect(runCli(root, ["callers", file, symbol]).stdout).not.toContain("Consumers:");
    }
    expect(runCli(root, ["impact", "api/dnd_spell.go"]).stdout).not.toContain("Consumers:");
    expect(ranked("api/dnd_spell.go", consumerRow)).toBe(false);
    expect(ranked("web/src/queries.ts", providerRow)).toBe(false);
  });
});
