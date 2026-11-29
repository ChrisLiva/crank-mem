import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { projectName } from "../src/hooks/lib/owner.ts";
import { registerProject } from "../src/hooks/lib/registry.ts";
import { buildGraph, childEnv, makeCrankHome, REPO_ROOT, withEnv } from "./helpers.ts";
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

test("prints files, import edges, the import specifier share and the resolved call share of each registered project, then the pooled edit push follow-through, and writes nothing", () => {
  const home = makeCrankHome();
  const root = fs.realpathSync(initedCopy(FILES));
  buildGraph(root);
  const broken = fs.realpathSync(initedCopy());
  fs.writeFileSync(path.join(broken, ".crank", "code.db"), "not a database");
  withEnv({ CRANK_HOME: home }, () => {
    registerProject(root);
    registerProject(broken);
  });
  const name = projectName(root);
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
  const run = metrics(home);
  expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: "" });
  expect(run.stdout).toContain(
    `${name}\n  files 7\n  import edges 2\n  import specifiers 2 of 3 (67%)\n  resolved calls 2 of 3 (67%)\n`,
  );
  expect(run.stdout).toContain("edit push: shown 1 of 1 (100%), silent 0 of 1 (0%)\n");
  expect(run.stdout).not.toContain("keep rule");
  expect(run.stdout).toContain(`${brokenName}: code graph not readable\n`);
  expect(snapshot(root)).toEqual(before);
});
