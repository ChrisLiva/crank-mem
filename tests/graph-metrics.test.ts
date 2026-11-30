import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { projectName } from "../src/hooks/lib/owner.ts";
import { registerProject } from "../src/hooks/lib/registry.ts";
import {
  buildGraph,
  childEnv,
  makeCrankHome,
  makeCrankProject,
  REPO_ROOT,
  seedMemory,
  withEnv,
} from "./helpers.ts";
import { rpcProject } from "./fixtures/rpc-project.ts";
import { initedCopy } from "./release-fixtures.ts";

const SCRIPT = path.join(REPO_ROOT, "scripts/graph-metrics.ts");
const FILES = {
  "package.json": JSON.stringify({ name: "root", workspaces: ["packages/*"] }),
  "packages/core/package.json": JSON.stringify({ name: "@x/core", main: "src/index.ts" }),
  "packages/core/src/index.ts": "export const core = 1;\n",
  "src/main.ts":
    'import { helper } from "./util";\n' +
    'import { core } from "@x/core";\n' +
    'import { missing } from "@x/core/nope";\n' +
    'import React from "react";\n' +
    "function local() {}\n" +
    "export function run() {\n  helper();\n  local();\n  twice();\n}\n",
  "src/util.ts": "export function helper() {}\n",
  // `twice` is defined twice and imported by no caller, so its site resolves to nothing.
  "src/a.ts": "export function twice() {}\n",
  "src/b.ts": "export function twice() {}\n",
};

function metrics(home: string) {
  return spawnSync(process.execPath, [SCRIPT], {
    env: childEnv({ CRANK_HOME: home }),
    encoding: "utf-8",
  });
}

/** Every path under `root`, each file's bytes, so a run that writes, adds or removes a file changes it. */
function snapshot(root: string): Record<string, Buffer | null> {
  return Object.fromEntries(
    fs
      .readdirSync(root, { recursive: true })
      .map(String)
      .sort()
      .map((name) => {
        const file = path.join(root, name);
        return [name, fs.statSync(file).isFile() ? fs.readFileSync(file) : null];
      }),
  );
}

const model = (table: string, cls: string) =>
  `from base import Base\n\n\nclass ${cls}(Base):\n    __table__ = "${table}"\n`;

test("prints files, import edges, the import specifier share, the resolved call share, the paired rpc contracts and the paired table contracts of each registered project, with the share of a hand-checked rpc list and of a hand-checked table list its pairs match, then the pooled edit push follow-through, and writes nothing", () => {
  const home = makeCrankHome();
  const root = fs.realpathSync(initedCopy(FILES));
  buildGraph(root);
  const broken = fs.realpathSync(initedCopy());
  fs.writeFileSync(path.join(broken, ".crank", "code.db"), "not a database");
  const rpc = fs.realpathSync(rpcProject());
  buildGraph(rpc);
  fs.mkdirSync(path.join(rpc, ".crank", "eval"), { recursive: true });
  const listed = [
    {
      rpc: "fx.dnd.v1.SpellService/ListSpells",
      provider: "api/dnd_spell.go:7",
      consumers: ["web/src/queries.ts:5"],
    },
    {
      rpc: "fx.nimble.v1.SpellService/ListSpells",
      provider: "api/nimble_spell.go:7",
      consumers: [],
    },
  ];
  fs.writeFileSync(
    path.join(rpc, ".crank", "eval", "contracts-rpc.jsonl"),
    listed.map((l) => JSON.stringify(l) + "\n").join(""),
  );
  // One query reads `spell`, which two model directories provide so the consumer's `dnd/` picks one,
  // and `character_class`, whose one provider shares no directory name with the query file.
  const provider = makeCrankProject({
    "dnd/spells/models.py": model("spell", "Spell"),
    "nimble/spells/models.py": model("spell", "NimbleSpell"),
    "aime/features/models.py": model("character_class", "CharacterClass"),
  });
  const consumer = makeCrankProject({
    "api/sql/dnd/queries.sql":
      "-- name: ListSpells :many\nSELECT * FROM spell s JOIN character_class c ON c.id = s.class_id;\n",
  });
  const providerName = projectName(provider);
  seedMemory(consumer, [], { links: [providerName] });
  buildGraph(provider);
  buildGraph(consumer);
  const consumerRow = "api/sql/dnd/queries.sql:1 ListSpells";
  const tableList = [
    { consumer: consumerRow, table: "spell", provider: `${providerName}: dnd/spells/models.py` },
    { consumer: consumerRow, table: "character_class", provider: null },
    { consumer: consumerRow, table: "source", provider: null },
  ];
  fs.mkdirSync(path.join(consumer, ".crank", "eval"), { recursive: true });
  fs.writeFileSync(
    path.join(consumer, ".crank", "eval", "contracts-table.jsonl"),
    tableList.map((l) => JSON.stringify(l) + "\n").join(""),
  );
  withEnv({ CRANK_HOME: home }, () => {
    registerProject(root);
    registerProject(broken);
    registerProject(rpc);
    registerProject(provider);
    registerProject(consumer);
  });
  const name = projectName(root);
  const rpcName = projectName(rpc);
  const brokenName = projectName(broken);
  const actor = { v: 1, agent: "claude", session: "s1" };
  const symbol = (name: string, arm: string, file: string) => ({
    name,
    arm,
    files: [file],
    skip: null,
  });
  const planted = [
    {
      ts: 1,
      channel: "edit-push",
      path: "src/main.ts",
      skip: null,
      symbols: [symbol("run", "shown", "src/util.ts"), symbol("local", "silent", "src/a.ts")],
    },
    {
      ts: 2,
      channel: "file-history",
      tool: "Read",
      shown: [],
      empty: [],
      seen: ["src/util.ts"],
      cut: [],
      bytes: 1,
    },
  ];
  fs.writeFileSync(
    path.join(root, ".crank", "usage.jsonl"),
    planted.map((l) => JSON.stringify({ ...actor, ...l }) + "\n").join(""),
  );
  const before = snapshot(root);
  const rpcBefore = snapshot(rpc);
  const consumerBefore = snapshot(consumer);
  const providerBefore = snapshot(provider);
  const run = metrics(home);
  expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: "" });
  expect(run.stdout).toContain(
    `${name}\n  files 7\n  import edges 2\n  import specifiers 2 of 3 (67%)\n  resolved calls 2 of 3 (67%)\n  rpc contracts 0 of 0 paired\n  table contracts 0 of 0 paired\n`,
  );
  expect(run.stdout).toContain(`${rpcName}\n  files `);
  expect(run.stdout).toContain("  rpc contracts 2 of 2 paired\n  rpc pairs 1 of 2 correct\n");
  expect(run.stdout).toContain(
    `${projectName(consumer)}\n  files 1\n  import edges 0\n  import specifiers 0 of 0 (0%)\n  resolved calls 0 of 0 (0%)\n  rpc contracts 0 of 0 paired\n  table contracts 1 of 2 paired\n  table pairs 2 of 3 correct\n`,
  );
  expect(run.stdout).toContain(`${providerName}\n  files 3\n`);
  expect(run.stdout).toContain("edit push: shown 1 of 1 (100%), silent 0 of 1 (0%)\n");
  expect(run.stdout).not.toContain("keep rule");
  expect(run.stdout).toContain(`${brokenName}: code graph not readable\n`);
  expect(snapshot(root)).toEqual(before);
  expect(snapshot(rpc)).toEqual(rpcBefore);
  expect(snapshot(consumer)).toEqual(consumerBefore);
  expect(snapshot(provider)).toEqual(providerBefore);
});

/** A provider and a consumer registered under one home; `linkedBy` names the project whose store holds the link, and `list` builds the consumer's hand-checked list from the provider's name. */
function tableMetrics(
  linkedBy: "provider" | "consumer",
  files: { provider: Record<string, string>; consumer: string },
  list: (providerName: string) => object[] = () => [],
) {
  const home = makeCrankHome();
  const provider = makeCrankProject(files.provider);
  const consumer = makeCrankProject({ "api/sql/dnd/queries.sql": files.consumer });
  if (linkedBy === "provider") seedMemory(provider, [], { links: [projectName(consumer)] });
  else seedMemory(consumer, [], { links: [projectName(provider)] });
  buildGraph(provider);
  buildGraph(consumer);
  fs.mkdirSync(path.join(consumer, ".crank", "eval"), { recursive: true });
  fs.writeFileSync(
    path.join(consumer, ".crank", "eval", "contracts-table.jsonl"),
    list(projectName(provider))
      .map((l) => JSON.stringify(l) + "\n")
      .join(""),
  );
  withEnv({ CRANK_HOME: home }, () => {
    registerProject(provider);
    registerProject(consumer);
  });
  const run = metrics(home);
  expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: "" });
  return { stdout: run.stdout, consumer };
}

test("a link held only by the provider's store still pairs the consumer's tables", () => {
  const { stdout, consumer } = tableMetrics("provider", {
    provider: {
      "dnd/spells/models.py": model("spell", "Spell"),
      "nimble/spells/models.py": model("spell", "NimbleSpell"),
    },
    consumer: "-- name: ListSpells :many\nSELECT * FROM spell;\n",
  });
  expect(stdout).toContain(`${projectName(consumer)}\n  files 1\n`);
  expect(stdout).toContain("  table contracts 1 of 1 paired\n");
});

test("a provider file that pairs through one table is not credited with another of its tables that stays unpaired", () => {
  // `dnd/spells/models.py` is the one `spell` provider under `dnd/`; two `dnd/` files provide `source`, so neither pairs for it.
  const row = "api/sql/dnd/queries.sql:1 ListSpells";
  const { stdout } = tableMetrics(
    "consumer",
    {
      provider: {
        "dnd/spells/models.py":
          'from base import Base\n\n\nclass Spell(Base):\n    __table__ = "spell"\n\n\nclass Source(Base):\n    __table__ = "source"\n',
        "nimble/spells/models.py": model("spell", "NimbleSpell"),
        "dnd/other/models.py": model("source", "OtherSource"),
      },
      consumer:
        "-- name: ListSpells :many\nSELECT * FROM spell s JOIN source src ON src.id = s.source_id;\n",
    },
    (providerName) => [
      { consumer: row, table: "spell", provider: `${providerName}: dnd/spells/models.py` },
      { consumer: row, table: "source", provider: null },
    ],
  );
  expect(stdout).toContain("  table contracts 1 of 2 paired\n  table pairs 2 of 2 correct\n");
});
