import * as fs from "node:fs";
import * as path from "node:path";

// .crank/config.json load with defaults, plus the always-on sensitive-file
// filter (not configurable — never index secrets).

export type Obj = Record<string, unknown>;

export const isObj = (v: unknown): v is Obj =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The JSON object in `file`; null when it is missing, unparsable or not an object (arrays included). */
export function readJsonObject(file: string): Obj | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));
    return isObj(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export { errorMessage } from "./wire.ts";

export const CRANK_DIR = ".crank";
export const CONFIG_FILE = "config.json";
/** Per-checkout settings, kept out of git by .crank/.gitignore's `/*` line. */
export const LOCAL_CONFIG_FILE = "config.local.json";
const MAX_FILE_SIZE_BYTES = 1024 * 1024;

// Hidden names are excluded by isExcluded's dot rule.
export const DEFAULT_EXCLUDES = [
  "node_modules",
  "dist",
  "build",
  "coverage",
  "__pycache__",
  "target",
  "*.min.js",
  "*.min.css",
];

/** What init did with Codex: left it alone, wired hooks for the user to review, or also wrote trust entries. */
export type CodexChoice = "skip" | "review" | "trust";

export interface CrankConfig {
  version: number;
  excludes: string[];
  max_file_size_bytes: number;
  /**
   * Cap on the session-start injection, in bytes. Claude Code caps
   * additionalContext at 10,000 characters and swaps an oversized injection
   * for a file path and a 2,000-character preview (ADR 0005), so a token
   * budget cannot see the limit that binds. UTF-8 bytes never undercount
   * characters, so a byte budget under the cap holds for any text.
   */
  injection_budget_bytes: number;
  adr_path: string;
  git: "commit" | "ignore" | "exclude";
  runtime: "bun" | "node";
  vendored_version: string;
  /**
   * Absolute path to the crank-mem these hooks were vendored from: a clone or
   * an installed copy's `current` link, so a session start can compare versions
   * and report drift (lib/drift.ts). Empty on installs predating the field;
   * `upgrade` stamps it. Saved to config.local.json, since the path differs per
   * checkout; a config.json that still holds one is read as the fallback.
   */
  clone_root: string;
  /** The Codex choice init recorded; null on an install that recorded none. */
  codex: CodexChoice | null;
  /** The project's name (`owner.ts` → `projectName`); null on an install that recorded none. */
  name: string | null;
  /** Write a per-run JSONL trace to .crank/debug.log (off by default). */
  debug: boolean;
  /**
   * Run background digests of finished sessions through `claude -p` (off by
   * default). Read only from config.local.json, so a committed config.json
   * cannot turn digests on for every checkout.
   */
  digest: boolean;
  /**
   * Keep each digested stretch's prose in the project's session-text store (on by default).
   * Read only from config.local.json, where only `false` turns it off; a config.local.json that exists
   * but does not parse turns it off. Written only by `setSessionText`; `saveConfig` leaves it as the
   * file holds it.
   */
  session_text: boolean;
  /** The project's id (`identity.ts`); "" on an install that has none. */
  id: string;
  /** The id is a random UUID because the project is in no git repo. */
  local_only: boolean;
  /** The `id` text `loadConfig` dropped for failing `isProjectId`; never saved. */
  invalidId?: string;
}

export function defaultConfig(): CrankConfig {
  return {
    version: 1,
    excludes: [...DEFAULT_EXCLUDES],
    max_file_size_bytes: MAX_FILE_SIZE_BYTES,
    injection_budget_bytes: 8192,
    adr_path: "docs/adr",
    git: "exclude",
    runtime: "bun",
    vendored_version: "0.0.0",
    clone_root: "",
    codex: null,
    name: null,
    debug: false,
    digest: false,
    session_text: true,
    id: "",
    local_only: false,
  };
}

/**
 * Retired fields. Unknown keys are normally carried through so a user's own
 * additions survive a round-trip; these are dropped instead, so a stale knob
 * that no longer governs anything doesn't linger in every installed config.
 */
const LEGACY_KEYS = new Set(["injection_budget_tokens", "codex_trust_written", "max_files"]);

const GIT_MODES: readonly CrankConfig["git"][] = ["commit", "ignore", "exclude"];
const RUNTIMES: readonly CrankConfig["runtime"][] = ["bun", "node"];
const CODEX_CHOICES: readonly CodexChoice[] = ["skip", "review", "trust"];

/**
 * Load config, accepting each known field only when it matches the expected
 * shape. Unknown keys are carried through verbatim so a user's additions
 * survive a load → save round-trip.
 */
export function loadConfig(crankDir: string): CrankConfig {
  const config = defaultConfig();
  const localFile = path.join(crankDir, LOCAL_CONFIG_FILE);
  const local = readJsonObject(localFile);
  config.digest = local?.digest === true;
  config.session_text =
    local === null ? localConfigProblem(crankDir) === null : local.session_text !== false;
  const raw = readJsonObject(path.join(crankDir, CONFIG_FILE));
  if (raw !== null) loadShared(config, raw);
  if (typeof local?.clone_root === "string") config.clone_root = local.clone_root;
  return config;
}

function loadShared(config: CrankConfig, raw: Obj): void {
  for (const key of Object.keys(config) as (keyof CrankConfig)[]) {
    const value = raw[key];
    if (
      value === undefined ||
      key === "digest" ||
      key === "session_text" ||
      key === "codex" ||
      key === "name"
    )
      continue;
    if (key === "id") continue;
    if (acceptedValue(key, value, config)) Object.assign(config, { [key]: value });
  }
  config.codex = codexChoice(raw);
  if (typeof raw.name === "string") config.name = raw.name;
  loadId(config, raw);
  carryUnknown(config, raw);
}

const SHA_ID = /^[0-9a-f]{40}(:[^:]+)?$/;
const UUID_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WORD_ID = /^[A-Za-z0-9._-]{1,64}$/;
/** A root-commit id (with an optional `:path`), a UUID, or a hand-written word. */
export function isProjectId(s: unknown): s is string {
  return typeof s === "string" && (SHA_ID.test(s) || UUID_ID.test(s) || WORD_ID.test(s));
}

/** Takes a valid `id`; a present one that fails `isProjectId` is recorded on `invalidId` instead. */
function loadId(config: CrankConfig, raw: Record<string, unknown>): void {
  if (raw.id === undefined || raw.id === "") return;
  if (isProjectId(raw.id)) config.id = raw.id;
  else config.invalidId = String(raw.id);
}

/** Whether a known field's raw value has the shape the field expects. */
function acceptedValue(key: keyof CrankConfig, value: unknown, config: CrankConfig): boolean {
  if (key === "excludes") return Array.isArray(value) && value.every((v) => typeof v === "string");
  if (key === "git") return GIT_MODES.includes(value as CrankConfig["git"]);
  if (key === "runtime") return RUNTIMES.includes(value as CrankConfig["runtime"]);
  return (
    typeof value === typeof config[key] &&
    (typeof value !== "number" || (Number.isFinite(value) && value > 0))
  );
}

/** Installs before `codex` recorded only whether init wrote trust entries. */
function codexChoice(raw: Record<string, unknown>): CodexChoice | null {
  if (CODEX_CHOICES.includes(raw.codex as CodexChoice)) return raw.codex as CodexChoice;
  return raw.codex_trust_written === true ? "trust" : null;
}

/** Copy unknown keys through verbatim; `key in config` also drops inherited names such as `__proto__`. */
function carryUnknown(config: CrankConfig, raw: Record<string, unknown>): void {
  for (const key of Object.keys(raw)) {
    if (key in config || LEGACY_KEYS.has(key)) continue;
    Object.assign(config, { [key]: raw[key] });
  }
}

/** Writes config.json without the per-checkout keys, which go to config.local.json beside any other keys it holds; throws, writing nothing, when config.local.json does not parse. */
export function saveConfig(crankDir: string, config: CrankConfig): void {
  const { digest, clone_root: cloneRoot, ...rest } = config;
  const problem = localConfigProblem(crankDir);
  if (problem !== null) throw new Error(problem);
  const shared: Record<string, unknown> = { ...rest };
  delete shared.session_text;
  delete shared.invalidId;
  if (shared.codex === null) delete shared.codex;
  if (shared.name === null) delete shared.name;
  if (shared.id === "") delete shared.id;
  if (shared.local_only === false) delete shared.local_only;
  fs.writeFileSync(path.join(crankDir, CONFIG_FILE), JSON.stringify(shared, null, 2) + "\n");
  writeLocal(crankDir, (local) => {
    if (digest) local.digest = true;
    else delete local.digest;
    if (cloneRoot !== "") local.clone_root = cloneRoot;
    else delete local.clone_root;
  });
}

/** Why config.local.json must not be rewritten: it exists and does not parse as a JSON object; null when it is absent or parses. */
export function localConfigProblem(crankDir: string): string | null {
  const file = path.join(crankDir, LOCAL_CONFIG_FILE);
  return readJsonObject(file) === null && fs.existsSync(file)
    ? `${file} does not parse as a JSON object; fix or delete it`
    : null;
}

/** Applies `edit` to config.local.json's object and writes it back, or removes the file when nothing is left in it. */
function writeLocal(crankDir: string, edit: (local: Obj) => void): void {
  const problem = localConfigProblem(crankDir);
  if (problem !== null) throw new Error(problem);
  const localFile = path.join(crankDir, LOCAL_CONFIG_FILE);
  const local = readJsonObject(localFile) ?? {};
  edit(local);
  if (Object.keys(local).length > 0)
    fs.writeFileSync(localFile, JSON.stringify(local, null, 2) + "\n");
  else fs.rmSync(localFile, { force: true });
}

const ANNOUNCED_KEY = "session_text_announced";

/** The user was told session text is kept: config.local.json's `session_text_announced` is true. */
export function sessionTextAnnounced(crankDir: string): boolean {
  return readJsonObject(path.join(crankDir, LOCAL_CONFIG_FILE))?.[ANNOUNCED_KEY] === true;
}

/** Records in config.local.json alone that the user was told; writes nothing when it is already recorded. */
export function markSessionTextAnnounced(crankDir: string): void {
  if (sessionTextAnnounced(crankDir)) return;
  writeLocal(crankDir, (local) => {
    local[ANNOUNCED_KEY] = true;
  });
}

/** Sets session text's switch in config.local.json alone, leaving config.json and the file's other keys as they are. */
export function setSessionText(crankDir: string, on: boolean): void {
  writeLocal(crankDir, (local) => {
    if (on) delete local.session_text;
    else local.session_text = false;
  });
}

const SENSITIVE_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".p8",
  ".p12",
  ".pfx",
  ".keystore",
  ".jks",
  ".ppk",
  ".kdbx",
  ".tfstate",
]);
const SENSITIVE_BASENAMES = new Set([".npmrc", ".netrc", ".htpasswd", ".pgpass"]);

/**
 * The filter as permission globs, for the read-only tools a consolidation run gets (ADR 0011).
 * The probed list matches isSensitiveFile under path.matchesGlob apart from case, and Claude Code
 * applies it regardless of case (ADR 0015).
 */
export const SENSITIVE_GLOBS: readonly string[] = [
  ...[...SENSITIVE_BASENAMES].map((b) => `**/${b}`),
  ...[...SENSITIVE_EXTENSIONS].map((ext) => `**/*${ext}`),
  "**/.env",
  "**/*.env",
  "**/.envrc",
  "**/.env.*",
  "**/id_rsa*",
  "**/id_dsa*",
  "**/id_ecdsa*",
  "**/id_ed25519*",
  "**/*credential*",
  "**/secrets.json",
  "**/secrets.yaml",
  "**/secrets.yml",
  "**/secrets.toml",
];

export function isSensitiveFile(basename: string): boolean {
  const lower = basename.toLowerCase();
  if (lower.endsWith(".env") || lower === ".envrc" || lower.startsWith(".env.")) return true;
  if (SENSITIVE_BASENAMES.has(lower)) return true;
  const dot = lower.lastIndexOf(".");
  if (dot >= 0 && SENSITIVE_EXTENSIONS.has(lower.slice(dot))) return true;
  if (/^id_(rsa|dsa|ecdsa|ed25519)/.test(lower)) return true;
  if (lower.includes("credential") || /^secrets\.(json|ya?ml|toml)$/.test(lower)) return true;
  return false;
}

/** True if relPath (posix separators) is excluded by config or sensitivity. */
export function isExcluded(relPath: string, excludes: string[]): boolean {
  const parts = relPath.split("/");
  const basename = parts[parts.length - 1]!;
  if (isSensitiveFile(basename)) return true;
  // Hidden paths — any dot-prefixed component (.claude/skills, .codex,
  // .github, .crank itself, .DS_Store) — are never indexed. Always on, like
  // the sensitive filter: agent/tool config trees don't belong in the code graph.
  if (parts.some((p) => p.startsWith("."))) return true;
  for (const pattern of excludes) {
    if (pattern.startsWith("*.")) {
      if (relPath.endsWith(pattern.slice(1))) return true;
    } else if (parts.includes(pattern)) {
      return true;
    }
  }
  return false;
}
