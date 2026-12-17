import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { isObj, type CrankConfig } from "../hooks/lib/config.ts";

// Additive wiring of hook entries into agent settings files, and its exact
// inverse. Merge adds missing entries and refreshes only command forms
// crank-mem itself emitted; removal deletes exactly the entries whose
// command references .crank/hooks/. Files are written as 2-space JSON.
//
// Every function here that takes `beforeWrite` calls it before any write, writes
// only when something changed, and returns whether it wrote. The one exception:
// `ensureCrankGitignore` passes only an existing file to `beforeWrite`.

export const CRANK_HOOK_MARKER = ".crank/hooks/";

/** True for a command from a current (.crank/hooks/) install. */
export function isCrankHookCommand(command: string | undefined): boolean {
  return !!command && command.includes(CRANK_HOOK_MARKER);
}

/** True for a command from a legacy pre-rename (non-dotted crank/hooks/) install. */
export function isLegacyHookCommand(command: string | undefined): boolean {
  return !!command && command.includes("crank/hooks/") && !command.includes(CRANK_HOOK_MARKER);
}

interface HookHandler {
  type: "command";
  command: string;
  timeout?: number;
}

interface HookGroup {
  matcher?: string;
  hooks: HookHandler[];
}

export type HooksMap = Record<string, HookGroup[]>;

type Agent = "claude" | "codex";

function commandParts(
  runtime: CrankConfig["runtime"],
  script: string,
  agent: Agent,
): { runner: string; p: string; c: string } {
  const runner = runtime === "bun" ? "bun" : "node --disable-warning=ExperimentalWarning";
  // Claude expands $CLAUDE_PROJECT_DIR; Codex runs hooks with the project cwd.
  const dir = agent === "claude" ? `"$CLAUDE_PROJECT_DIR"/.crank/hooks` : ".crank/hooks";
  return { runner, p: `${dir}/${script}`, c: `${dir}/bunfig.toml` };
}

export function hookCommand(runtime: CrankConfig["runtime"], script: string, agent: Agent): string {
  const { runner, p, c } = commandParts(runtime, script, agent);
  // A committed settings file outlives .crank/ in clean checkouts and
  // worktrees; without the script the hook exits 0 instead of failing. Bun
  // exits 1 on a missing --config file, so a missing config exits 0 too. Bun
  // would otherwise load the project's .env and bunfig.toml; node loads neither.
  if (runtime === "bun")
    return `[ ! -f ${p} ] || [ ! -f ${c} ] || bun --no-env-file --config=${c} ${p}`;
  return `[ ! -f ${p} ] || ${runner} ${p}`;
}

/** Every command form crank-mem has emitted for a script: the unguarded form, the
 * guarded form, and the guarded form with bun's env and config flags, for both
 * runtimes and both agents. */
function commandForms(script: string): Set<string> {
  const forms = new Set<string>();
  for (const runtime of ["bun", "node"] as const) {
    for (const agent of ["claude", "codex"] as const) {
      const { runner, p } = commandParts(runtime, script, agent);
      forms
        .add(`${runner} ${p}`)
        .add(`[ ! -f ${p} ] || ${runner} ${p}`)
        .add(hookCommand(runtime, script, agent));
    }
  }
  return forms;
}

/**
 * The subagent types that get the SubagentStart excerpt. The anchored list
 * leaves out custom and plugin agents; ADR 0007 records the census behind it.
 */
const SUBAGENT_MATCHER = "^(general-purpose|Explore|Plan|workflow-subagent)$";

/** The hook entries crank-mem wires, per agent. */
export function crankHooks(runtime: CrankConfig["runtime"], agent: Agent): HooksMap {
  const matcher = agent === "claude" ? "Write|Edit|MultiEdit" : "apply_patch";
  const entry = (script: string): HookHandler => ({
    type: "command",
    command: hookCommand(runtime, script, agent),
    timeout: 10,
  });
  const map: HooksMap = {
    SessionStart: [{ hooks: [entry("session-start.ts")] }],
    PostToolUse: [{ matcher, hooks: [entry("post-write.ts")] }],
  };
  // After the existing keys, so SessionStart stays first in the map.
  map.PreToolUse = [
    { matcher: agent === "claude" ? "Edit|Write" : "apply_patch", hooks: [entry("pre-edit.ts")] },
  ];
  // File history, the brief, Stop, SessionEnd and SubagentStart are Claude-only; Codex has no digests.
  if (agent === "claude") {
    // After the write group, so PostToolUse[0] stays the write matcher.
    map.PostToolUse!.push({ matcher: "Read|Bash", hooks: [entry("post-read.ts")] });
    map.PostToolUse!.push({ matcher: "*", hooks: [entry("subagent-brief.ts")] });
    map.Stop = [{ hooks: [entry("stop.ts")] }];
    map.SessionEnd = [{ hooks: [entry("session-end.ts")] }];
    map.SubagentStart = [{ matcher: SUBAGENT_MATCHER, hooks: [entry("subagent-start.ts")] }];
  }
  return map;
}

/** The scripts crankHooks wires, for either agent. */
function wiredScripts(): Set<string> {
  const scripts = new Set<string>();
  for (const agent of ["claude", "codex"] as const)
    for (const groups of Object.values(crankHooks("bun", agent)))
      for (const group of groups) scripts.add(hookScript(group.hooks[0]!.command)!);
  return scripts;
}

/** True for a command that is exactly a form crank-mem emits for one of the scripts it wires. */
export function isEmittedHookCommand(command: string | undefined): boolean {
  const script = hookScript(command);
  return script !== undefined && wiredScripts().has(script) && commandForms(script).has(command!);
}

/** Hook scripts earlier releases wired and this one no longer ships. */
const RETIRED_HOOK_SCRIPTS = new Set(["pre-agent.ts"]);

/** True for a command that runs a retired hook script from .crank/hooks/. */
export function isRetiredHookCommand(command: string | undefined): boolean {
  return RETIRED_HOOK_SCRIPTS.has(hookScript(command) ?? "");
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(file, "utf-8"));
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
}

/** The script a command runs from .crank/hooks/, or undefined. */
function hookScript(command: string | undefined): string | undefined {
  if (!isCrankHookCommand(command)) return undefined;
  return command!
    .slice(command!.indexOf(CRANK_HOOK_MARKER) + CRANK_HOOK_MARKER.length)
    .split(/[\s"']/)[0];
}

/**
 * Wire crank hook groups into a settings-shaped file ({hooks: {Event: []}}
 * — Claude settings.json and Codex hooks.json share this shape), additively.
 * A group in a form crank-mem emitted is replaced in place by the current
 * one, and further copies are dropped. A command the user edited that runs
 * the same script counts as wired and stays as written. Events with no group
 * for their script are appended. Everything else is preserved.
 */
export function mergeHooksIntoFile(
  file: string,
  add: HooksMap,
  beforeWrite?: (file: string) => void,
): boolean {
  const root: Record<string, unknown> = fs.existsSync(file) ? readJson(file) : {};
  const before = JSON.stringify(root);
  const hooks = (root.hooks ?? {}) as Record<string, unknown>;
  for (const [event, groups] of Object.entries(add)) {
    let list = Array.isArray(hooks[event]) ? (hooks[event] as HookGroup[]) : [];
    for (const want of groups) {
      const script = hookScript(want.hooks[0]?.command);
      const forms = commandForms(script ?? "");
      const runs = (g: HookGroup) => (g.hooks ?? []).some((h) => hookScript(h.command) === script);
      const ours = (g: HookGroup) => (g.hooks ?? []).every((h) => forms.has(h.command ?? ""));
      const userWired = list.some((g) => runs(g) && !ours(g));
      let placed = userWired;
      list = list.flatMap((g) => {
        if (!runs(g) || !ours(g)) return [g];
        if (placed) return [];
        placed = true;
        return [want];
      });
      if (!placed) list.push(want);
    }
    hooks[event] = list;
  }
  root.hooks = hooks;
  if (JSON.stringify(root) === before) return false;
  beforeWrite?.(file);
  writeJson(file, root);
  return true;
}

/** True when a settings-shaped file holds any crank hook group. */
export function hasCrankHooks(file: string): boolean {
  try {
    const hooks = readJson(file).hooks as Record<string, HookGroup[]> | undefined;
    return Object.values(hooks ?? {}).some(
      (groups) =>
        Array.isArray(groups) &&
        groups.some((g) => (g.hooks ?? []).some((h) => isCrankHookCommand(h.command))),
    );
  } catch {
    return false;
  }
}

/**
 * The groups without the handlers `matches` selects, or undefined when none
 * matched. A group the removal emptied is dropped; a group that was already
 * empty stays.
 */
function withoutHandlers(
  groups: HookGroup[],
  matches: (command: string | undefined) => boolean,
): HookGroup[] | undefined {
  let removed = false;
  const kept: HookGroup[] = [];
  for (const g of groups) {
    const handlers = g.hooks ?? [];
    const left = handlers.filter((h) => !matches(h.command));
    if (left.length === handlers.length) {
      kept.push(g);
      continue;
    }
    removed = true;
    if (left.length > 0) kept.push({ ...g, hooks: left });
  }
  return removed ? kept : undefined;
}

/**
 * Remove every handler whose command references .crank/hooks/, keeping the
 * user's other handlers in the same group. Drops a group the removal emptied,
 * an event left with no group and an empty hooks object. Returns false if
 * nothing matched, the file does not exist or parsing failed (leave it alone).
 */
export function removeCrankHooksFromFile(
  file: string,
  matches: (command: string | undefined) => boolean = isCrankHookCommand,
  beforeWrite?: (file: string) => void,
): boolean {
  if (!fs.existsSync(file)) return false;
  let root: Record<string, unknown>;
  try {
    root = readJson(file);
  } catch {
    return false;
  }
  const hooks = root.hooks as Record<string, HookGroup[]> | undefined;
  if (!hooks) return false;
  let changed = false;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept = withoutHandlers(groups, matches);
    if (!kept) continue;
    changed = true;
    if (kept.length === 0) delete hooks[event];
    else hooks[event] = kept;
  }
  if (Object.keys(hooks).length === 0) delete root.hooks;
  if (!changed) return false;
  beforeWrite?.(file);
  writeJson(file, root);
  return true;
}

export const CRANK_ALLOW_RULES = [
  "Bash(crank-mem search *)",
  "Bash(crank-mem timeline *)",
  "Bash(crank-mem get *)",
  "Bash(crank-mem outline *)",
  "Bash(crank-mem unfold *)",
  "Bash(crank-mem callers *)",
  "Bash(crank-mem callees *)",
  "Bash(crank-mem impact *)",
  "Bash(crank-mem anatomy *)",
] as const;
/** The rule earlier releases wrote, which pre-approved every crank-mem subcommand. */
const LEGACY_ALLOW_RULE = "Bash(crank-mem *)";

/**
 * Put CRANK_ALLOW_RULES in a Claude settings file's permissions.allow,
 * creating the keys when missing: drops LEGACY_ALLOW_RULE, keeps every other
 * entry in place, and appends each missing rule in order. Leaves a file that
 * is not a JSON object, or a foreign-shaped permissions/allow, alone.
 */
export function addAllowRule(file: string, beforeWrite?: (file: string) => void): boolean {
  const root: unknown = fs.existsSync(file) ? readJson(file) : {};
  if (!isObj(root)) return false;
  const permissions = "permissions" in root ? root.permissions : {};
  if (!isObj(permissions)) return false;
  const allow = "allow" in permissions ? permissions.allow : [];
  if (!Array.isArray(allow)) return false;
  const kept = allow.filter((rule) => rule !== LEGACY_ALLOW_RULE);
  const next = [...kept, ...CRANK_ALLOW_RULES.filter((rule) => !kept.includes(rule))];
  if (next.length === allow.length && next.every((rule, i) => rule === allow[i])) return false;
  permissions.allow = next;
  root.permissions = permissions;
  beforeWrite?.(file);
  writeJson(file, root);
  return true;
}

/**
 * Remove CRANK_ALLOW_RULES and LEGACY_ALLOW_RULE from permissions.allow,
 * dropping an allow array and a permissions object the removal emptied.
 * Returns false without writing when the file is missing, does not parse, or
 * holds no such entry.
 */
export function removeAllowRule(file: string): boolean {
  if (!fs.existsSync(file)) return false;
  let root: Record<string, unknown>;
  try {
    root = readJson(file);
  } catch {
    return false;
  }
  if (!isObj(root)) return false;
  const permissions = root.permissions;
  if (!isObj(permissions) || !Array.isArray(permissions.allow)) return false;
  const ours: unknown[] = [...CRANK_ALLOW_RULES, LEGACY_ALLOW_RULE];
  const kept = permissions.allow.filter((rule) => !ours.includes(rule));
  if (kept.length === permissions.allow.length) return false;
  if (kept.length === 0) delete permissions.allow;
  else permissions.allow = kept;
  if (Object.keys(permissions).length === 0) delete root.permissions;
  writeJson(file, root);
  return true;
}

const IGNORE_LINE = ".crank/";
const IGNORE_COMMENT = "# crank-mem";
const IGNORE_BLOCK = `${IGNORE_COMMENT}\n${IGNORE_LINE}\n`;
/** The block a legacy pre-rename install appended (non-dotted crank/). */
export const LEGACY_IGNORE_BLOCK = `${IGNORE_COMMENT}\ncrank/\n`;

/** Append our ignore block if .crank/ isn't covered. Creates the file if needed. */
export function addIgnoreLines(file: string, beforeWrite?: (file: string) => void): boolean {
  const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : "";
  if (existing.split("\n").some((l) => l.trim() === IGNORE_LINE)) return false;
  const sep = existing === "" || existing.endsWith("\n") ? "" : "\n";
  beforeWrite?.(file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, existing + sep + IGNORE_BLOCK);
  return true;
}

/**
 * Remove exactly the block addIgnoreLines appended. A user's own `.crank/`
 * line (which made addIgnoreLines skip) has no crank-mem comment and is
 * left untouched; no match means no rewrite.
 */
export function removeIgnoreLines(file: string, block: string = IGNORE_BLOCK): void {
  if (!fs.existsSync(file)) return;
  const content = fs.readFileSync(file, "utf-8");
  if (!content.includes(block)) return;
  fs.writeFileSync(file, content.replace(block, ""));
}

// An allowlist: in commit mode only crank-mem's tracked files enter git, never
// backups, memory.db, usage.jsonl, the lockfile, the debug log, or another
// tool's files.
const CRANK_GITIGNORE = "/*\n!/.gitignore\n!/config.json\n!/journal.md\n!/hooks/\n";

/**
 * Write CRANK_GITIGNORE to .crank/.gitignore unless it is already there. Only
 * an existing file, which another tool sharing .crank/ or an older crank-mem
 * may have written, reaches `beforeWrite`. A missing one is not reported, so
 * a restore never deletes the allowlist and exposes a kept .crank/ to git.
 */
export function ensureCrankGitignore(
  crankDir: string,
  beforeWrite: (file: string) => void,
): boolean {
  const file = path.join(crankDir, ".gitignore");
  const exists = fs.existsSync(file);
  if (exists && fs.readFileSync(file, "utf-8") === CRANK_GITIGNORE) return false;
  if (exists) beforeWrite(file);
  fs.writeFileSync(file, CRANK_GITIGNORE);
  return true;
}

/**
 * Commit mode needs .crank/config.json in git. Strip crank-mem's own ignore
 * block from each file that makes git ignore it (left by an earlier ignore or
 * exclude-mode init), calling `beforeStrip` first. Returns the foreign rule
 * that still ignores it as `source:line (pattern)`, or null.
 */
export function unignoreCrank(root: string, beforeStrip: (file: string) => void): string | null {
  const git = (...args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf-8" });
  const top = git("rev-parse", "--show-toplevel").stdout?.trim();
  if (!top) return null;
  for (;;) {
    const [, source, line, pattern] =
      git("check-ignore", "-v", "--", ".crank/config.json").stdout?.match(/^(.*):(\d+):(.*)\t/) ??
      [];
    // No match, or a re-including `!` match, which -v also reports with exit 0.
    if (!source || !pattern || pattern.startsWith("!")) return null;
    // check-ignore names sources relative to the repo top, not the cwd.
    const file = path.resolve(top, source);
    const content = fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : "";
    if (pattern !== IGNORE_LINE || !content.includes(IGNORE_BLOCK))
      return `${source}:${line} (${pattern})`;
    beforeStrip(file);
    removeIgnoreLines(file);
  }
}

// The snippet older releases appended; Codex 0.169.0 fails to load a config
// with a second `[features]` table, so only the removal remains.
const CODEX_FEATURES_SNIPPET = "\n# crank-mem\n[features]\nhooks = true\n";

/** Remove exactly the snippet older releases appended (if present). */
export function removeCodexFeatures(file: string, beforeWrite?: (file: string) => void): boolean {
  if (!fs.existsSync(file)) return false;
  const content = fs.readFileSync(file, "utf-8");
  if (!content.includes(CODEX_FEATURES_SNIPPET)) return false;
  beforeWrite?.(file);
  fs.writeFileSync(file, content.replace(CODEX_FEATURES_SNIPPET, ""));
  return true;
}
