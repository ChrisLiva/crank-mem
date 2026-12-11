import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  isExcluded,
  isSensitiveFile,
  loadConfig,
  saveConfig,
  setSessionText,
  defaultConfig,
  DEFAULT_EXCLUDES,
  CONFIG_FILE,
  LOCAL_CONFIG_FILE,
} from "../src/hooks/lib/config.ts";
import {
  REPO_ROOT,
  fakeCloneRoot,
  makeCrankHome,
  makeCrankProject,
  runCli,
  runHook,
  stopDigests,
  waitFor,
} from "./helpers.ts";
import {
  claudePostWrite,
  claudeSessionEnd,
  claudeSessionStart,
  claudeStop,
} from "./fixtures/payloads.ts";

function dirWithConfig(json: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crank-config-"));
  fs.writeFileSync(path.join(dir, CONFIG_FILE), json);
  return dir;
}

describe("loadConfig sanitization", () => {
  test("wrong-typed fields fall back to defaults, valid fields kept", () => {
    const dir = dirWithConfig(
      JSON.stringify({
        excludes: "oops",
        max_file_size_bytes: "many",
        injection_budget_bytes: 2000,
        adr_path: "adr",
      }),
    );
    const config = loadConfig(dir);
    expect(config.excludes).toEqual(DEFAULT_EXCLUDES);
    expect(config.max_file_size_bytes).toBe(defaultConfig().max_file_size_bytes);
    expect(config.injection_budget_bytes).toBe(2000);
    expect(config.adr_path).toBe("adr");
    expect(config.digest).toBe(false);
    expect(loadConfig(dirWithConfig(JSON.stringify({ digest: "yes" }))).digest).toBe(false);
    expect(loadConfig(dirWithConfig(JSON.stringify({ excludes: ["dist", 42] }))).excludes).toEqual(
      DEFAULT_EXCLUDES,
    );
    expect(
      loadConfig(dirWithConfig(JSON.stringify({ excludes: ["dist", "vendor"] }))).excludes,
    ).toEqual(["dist", "vendor"]);
    for (const local of ["", "not json", "[true]", "null", `{"digest":"true"}`, `{"digest":1}`]) {
      const localDir = dirWithConfig("{}");
      fs.writeFileSync(path.join(localDir, LOCAL_CONFIG_FILE), local);
      expect(loadConfig(localDir).digest).toBe(false);
    }
    const onDir = dirWithConfig("{}");
    fs.writeFileSync(path.join(onDir, LOCAL_CONFIG_FILE), `{"digest":true}`);
    expect(loadConfig(onDir).digest).toBe(true);
  });

  test("zero, negative and non-finite numbers rejected", () => {
    const dir = dirWithConfig(
      JSON.stringify({ injection_budget_bytes: -1, max_file_size_bytes: 0 }),
    );
    const config = loadConfig(dir);
    expect(config.injection_budget_bytes).toBe(defaultConfig().injection_budget_bytes);
    expect(config.max_file_size_bytes).toBe(defaultConfig().max_file_size_bytes);
    const infinite = dirWithConfig(`{"max_file_size_bytes": 1e999}`);
    expect(loadConfig(infinite).max_file_size_bytes).toBe(defaultConfig().max_file_size_bytes);
  });

  test("enum fields reject unknown values", () => {
    const dir = dirWithConfig(JSON.stringify({ git: "rebase", runtime: "deno" }));
    const config = loadConfig(dir);
    expect(config.git).toBe("exclude");
    expect(config.runtime).toBe("bun");
    const accepted = loadConfig(dirWithConfig(JSON.stringify({ runtime: "node", git: "commit" })));
    expect(accepted.runtime).toBe("node");
    expect(accepted.git).toBe("commit");
  });

  test("non-object config falls back entirely", () => {
    expect(loadConfig(dirWithConfig(`"just a string"`))).toEqual(defaultConfig());
    expect(loadConfig(dirWithConfig(`["a","b"]`))).toEqual(defaultConfig());
  });

  test("unknown user keys survive a load → save round-trip, and the retired max_files and token budget do not", () => {
    const dir = dirWithConfig(
      JSON.stringify({ max_files: 42, injection_budget_tokens: 5000, my_note: "keep me" }),
    );
    saveConfig(dir, loadConfig(dir));
    const written = JSON.parse(fs.readFileSync(path.join(dir, CONFIG_FILE), "utf-8"));
    expect(written.my_note).toBe("keep me");
    expect("max_files" in written).toBe(false);
    expect("injection_budget_tokens" in written).toBe(false);
    expect(written.injection_budget_bytes).toBe(8192);
  });
});

describe("clone_root", () => {
  const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf-8"));

  test("clone_root is read from config.local.json first and upgrade moves it out of config.json", async () => {
    // The local file wins; config.json is the fallback; saving moves the value and keeps other keys.
    const dir = dirWithConfig(JSON.stringify({ clone_root: "/shared", mine: { k: [1, "é"] } }));
    const localFile = path.join(dir, LOCAL_CONFIG_FILE);
    fs.writeFileSync(localFile, JSON.stringify({ clone_root: "/local", note: "keep" }));
    expect(loadConfig(dir).clone_root).toBe("/local");
    fs.writeFileSync(localFile, JSON.stringify({ note: "keep" }));
    expect(loadConfig(dir).clone_root).toBe("/shared");
    fs.writeFileSync(localFile, JSON.stringify({ clone_root: 7 }));
    expect(loadConfig(dir).clone_root).toBe("/shared");
    fs.writeFileSync(localFile, JSON.stringify({ note: "keep", digest: true }));
    saveConfig(dir, loadConfig(dir));
    expect(readJson(path.join(dir, CONFIG_FILE)).clone_root).toBeUndefined();
    expect(readJson(path.join(dir, CONFIG_FILE)).mine).toEqual({ k: [1, "é"] });
    expect(readJson(localFile)).toEqual({ clone_root: "/shared", digest: true, note: "keep" });
    expect(loadConfig(dir)).toMatchObject({ clone_root: "/shared", digest: true });
    // The local file goes only when it would be empty.
    saveConfig(dir, { ...loadConfig(dir), clone_root: "", digest: false });
    expect(readJson(localFile)).toEqual({ note: "keep" });
    fs.writeFileSync(localFile, JSON.stringify({ clone_root: "/x" }));
    saveConfig(dir, { ...loadConfig(dir), clone_root: "" });
    expect(fs.existsSync(localFile)).toBe(false);

    // A project with clone_root only in config.json still starts the daemon.
    const fake = fakeCloneRoot();
    const root = makeCrankProject();
    const configFile = path.join(root, ".crank", CONFIG_FILE);
    const user = { team: { owners: ["é", "ü"], n: 1 } };
    fs.writeFileSync(
      configFile,
      JSON.stringify({ ...readJson(configFile), clone_root: fake.root, ...user }, null, 2),
    );
    const note = { note: "mine", list: [1, 2] };
    const rootLocal = path.join(root, ".crank", LOCAL_CONFIG_FILE);
    fs.writeFileSync(rootLocal, JSON.stringify(note));
    const home = makeCrankHome();
    fs.writeFileSync(path.join(root, "w.ts"), "export const w = 1;\n");
    const hook = runHook(
      "src/hooks/post-write.ts",
      JSON.stringify(claudePostWrite(root, path.join(root, "w.ts"))),
      undefined,
      { CRANK_HOME: home },
    );
    expect(hook.status).toBe(0);
    await waitFor(() => fake.starts() === 1, 5000);
    expect(fake.starts()).toBe(1);

    // upgrade moves it, and the user-owned keys in both files survive.
    stopDigests(home);
    const upgrade = runCli(root, ["upgrade"], { CRANK_HOME: home });
    expect(upgrade.status).toBe(0);
    const shared = readJson(configFile);
    expect(shared.clone_root).toBeUndefined();
    expect(JSON.stringify(shared.team)).toBe(JSON.stringify(user.team));
    const local = readJson(rootLocal);
    expect(local.clone_root).toBe(REPO_ROOT);
    expect(JSON.stringify({ note: local.note, list: local.list })).toBe(JSON.stringify(note));
    // A second upgrade changes neither file.
    const before = [fs.readFileSync(configFile), fs.readFileSync(rootLocal)];
    expect(runCli(root, ["upgrade"], { CRANK_HOME: home }).status).toBe(0);
    expect(fs.readFileSync(configFile).equals(before[0]!)).toBe(true);
    expect(fs.readFileSync(rootLocal).equals(before[1]!)).toBe(true);
  }, 60_000);
});

describe("session_text", () => {
  const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf-8"));

  test("it is on by default and only config.local.json's false turns it off", () => {
    expect(loadConfig(dirWithConfig("{}")).session_text).toBe(true);
    expect(defaultConfig().session_text).toBe(true);
    const dir = dirWithConfig("{}");
    const localFile = path.join(dir, LOCAL_CONFIG_FILE);
    fs.writeFileSync(localFile, `{"session_text":false}`);
    expect(loadConfig(dir).session_text).toBe(false);
    for (const value of [`"false"`, "0", "null", "[]"]) {
      fs.writeFileSync(localFile, `{"session_text":${value}}`);
      expect(loadConfig(dir).session_text).toBe(true);
    }
  });

  test("a config.local.json that does not parse reads session text as off", () => {
    for (const content of ["{not json", "[1]"]) {
      const dir = dirWithConfig("{}");
      fs.writeFileSync(path.join(dir, LOCAL_CONFIG_FILE), content);
      expect(loadConfig(dir).session_text).toBe(false);
    }
  });

  test("a committed config.json cannot turn it off and saving never writes it there", () => {
    const dir = dirWithConfig(JSON.stringify({ session_text: false }));
    expect(loadConfig(dir).session_text).toBe(true);
    saveConfig(dir, loadConfig(dir));
    expect(readJson(path.join(dir, CONFIG_FILE)).session_text).toBeUndefined();
  });

  test("saving leaves config.local.json's session_text as the file holds it", () => {
    const dir = dirWithConfig("{}");
    const localFile = path.join(dir, LOCAL_CONFIG_FILE);
    fs.writeFileSync(localFile, JSON.stringify({ digest: true, note: "keep" }));
    const loaded = loadConfig(dir);
    setSessionText(dir, false);
    saveConfig(dir, loaded);
    expect(readJson(localFile)).toEqual({ digest: true, note: "keep", session_text: false });
    saveConfig(dir, { ...loadConfig(dir), session_text: true });
    expect(readJson(localFile)).toEqual({ digest: true, note: "keep", session_text: false });
    expect(readJson(path.join(dir, CONFIG_FILE)).session_text).toBeUndefined();
  });

  test("setSessionText changes only config.local.json's key", () => {
    const shared = `{  "version":1,\n "adr_path" :   "docs/adr"  }\n`;
    const dir = dirWithConfig(shared);
    const localFile = path.join(dir, LOCAL_CONFIG_FILE);
    fs.writeFileSync(localFile, `{"digest":true,"clone_root":"/x"}`);
    setSessionText(dir, false);
    expect(fs.readFileSync(path.join(dir, CONFIG_FILE), "utf-8")).toBe(shared);
    expect(readJson(localFile)).toEqual({ digest: true, clone_root: "/x", session_text: false });
    setSessionText(dir, true);
    expect(readJson(localFile)).toEqual({ digest: true, clone_root: "/x" });
    fs.writeFileSync(localFile, `{"session_text":false}`);
    setSessionText(dir, true);
    expect(fs.existsSync(localFile)).toBe(false);
    setSessionText(dir, false);
    expect(readJson(localFile)).toEqual({ session_text: false });
    expect(fs.readFileSync(path.join(dir, CONFIG_FILE), "utf-8")).toBe(shared);
  });
});

describe("a config.local.json that does not parse", () => {
  const BROKEN = '{"digest": true, "clone_root": "/somewhere", ';
  const LINE = "config.local.json does not parse as a JSON object; fix or delete it.";

  test("no writer rebuilds it", () => {
    for (const content of [BROKEN, "[1]", "null", ""]) {
      const dir = dirWithConfig("{}");
      const localFile = path.join(dir, LOCAL_CONFIG_FILE);
      fs.writeFileSync(localFile, content);
      const before = [fs.readFileSync(path.join(dir, CONFIG_FILE)), fs.readFileSync(localFile)];
      expect(() => setSessionText(dir, true)).toThrow("does not parse as a JSON object");
      expect(() => saveConfig(dir, loadConfig(dir))).toThrow("does not parse as a JSON object");
      expect(fs.readFileSync(path.join(dir, CONFIG_FILE)).equals(before[0]!)).toBe(true);
      expect(fs.readFileSync(localFile).equals(before[1]!)).toBe(true);
    }
  });

  test("upgrade refuses the project and changes nothing", () => {
    const root = makeCrankProject();
    const crankDir = path.join(root, ".crank");
    fs.writeFileSync(path.join(crankDir, LOCAL_CONFIG_FILE), BROKEN);
    const state = () => ({
      shared: fs.readFileSync(path.join(crankDir, CONFIG_FILE), "utf-8"),
      local: fs.readFileSync(path.join(crankDir, LOCAL_CONFIG_FILE), "utf-8"),
      entries: fs.readdirSync(crankDir).sort(),
    });
    const before = state();
    const upgrade = runCli(root, ["upgrade"]);
    expect(upgrade.status).toBe(1);
    expect(upgrade.stderr).toContain(LINE);
    expect(state()).toEqual(before);
  });

  test("hooks leave it as it is and say nothing about it", () => {
    const root = makeCrankProject({ "a.ts": "export const a = 1;\n" });
    const localFile = path.join(root, ".crank", LOCAL_CONFIG_FILE);
    fs.writeFileSync(localFile, BROKEN);
    const transcript = path.join(root, "t.jsonl");
    fs.copyFileSync(path.join(REPO_ROOT, "tests/fixtures/transcript.jsonl"), transcript);
    const payloads: [string, Record<string, unknown>][] = [
      ["src/hooks/session-start.ts", claudeSessionStart(root)],
      ["src/hooks/stop.ts", claudeStop(root)],
      ["src/hooks/session-end.ts", claudeSessionEnd(root, transcript)],
      ["src/hooks/post-write.ts", claudePostWrite(root, path.join(root, "a.ts"))],
    ];
    for (const [script, payload] of payloads) {
      const run = runHook(script, JSON.stringify(payload), undefined, {
        CRANK_HOME: makeCrankHome(),
      });
      expect(run.status).toBe(0);
      expect(run.stdout).not.toContain("config.local.json");
      expect(fs.readFileSync(localFile, "utf-8")).toBe(BROKEN);
    }
  });
});

describe("isSensitiveFile", () => {
  test("flags env files, keys, credentials", () => {
    for (const f of [
      ".env",
      ".env.local",
      "prod.env",
      ".envrc",
      "server.pem",
      "id_rsa",
      "id_ed25519.pub",
      "aws-credentials.json",
      "secrets.yaml",
      ".npmrc",
      "app.key",
      "terraform.tfstate",
    ]) {
      expect(isSensitiveFile(f)).toBe(true);
    }
  });
  test("passes normal files", () => {
    for (const f of [
      "index.ts",
      "README.md",
      "environment.ts",
      "keyboard.ts",
      "foo.envelope",
      "env.ts",
    ]) {
      expect(isSensitiveFile(f)).toBe(false);
    }
  });
});

describe("isExcluded", () => {
  test("directory segment match", () => {
    expect(isExcluded("node_modules/x/index.js", DEFAULT_EXCLUDES)).toBe(true);
    expect(isExcluded("src/node_modules_helper.ts", DEFAULT_EXCLUDES)).toBe(false);
    expect(isExcluded("dist2/app.min.js", DEFAULT_EXCLUDES)).toBe(true);
  });
  test("hidden paths always excluded, even with empty excludes", () => {
    for (const p of [
      ".crank/anatomy.md",
      ".claude/skills/tdd/SKILL.md",
      ".codex/hooks.json",
      ".agents/skills/gsap-core/SKILL.md",
      "web/.playwright-mcp/shot.yml",
      ".DS_Store",
      "src/.hidden.ts",
    ]) {
      expect(isExcluded(p, [])).toBe(true);
    }
    // Dots inside a name do not exclude.
    expect(isExcluded("src/app.module.ts", [])).toBe(false);
    expect(isExcluded("v1.2/notes.md", [])).toBe(false);
  });
  test("sensitive always excluded even with empty excludes", () => {
    expect(isExcluded("config/.env.production", [])).toBe(true);
  });
});
