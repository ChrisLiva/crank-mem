import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "./args.ts";
import { COMMANDS } from "./commands.ts";
import { cliVersion, installedCopy, REPO_ROOT, toolRoot } from "./version.ts";
import { printUpdateNotice } from "./updates.ts";
import { dashboardCurrent, dashboardDir, installPackages, setUpDashboard } from "./setup.ts";
import { brokenLocalConfig, openProject, reportMigration, reportOrphans } from "./project.ts";
import { newBackupDir } from "./backups.ts";
import { printReport, repairInstall, resolveCodex } from "./install.ts";
import {
  failedLine,
  importCerebrum,
  importPreferences,
  movedLine,
  recoverCerebrum,
} from "./import-cerebrum.ts";
import {
  CONFIG_FILE,
  CRANK_DIR,
  errorMessage,
  loadConfig,
  readJsonObject,
  saveConfig,
  sessionTextAnnounced,
} from "../hooks/lib/config.ts";
import { CLI_LOCK_BUDGET_MS, withLock } from "../hooks/lib/lock.ts";
import { computeProjectId } from "../hooks/lib/identity.ts";
import { memoryPath, migrateStore } from "../hooks/lib/memory.ts";
import { projectName, storeDir } from "../hooks/lib/owner.ts";
import { registeredRoots } from "../hooks/lib/registry.ts";
import { scanCompleteLine, startParsing, writeFileFacts } from "./scan.ts";
import { ensureDaemon } from "../hooks/lib/spool.ts";
import { readStopState, restrictToOwner } from "../hooks/lib/user-state.ts";
import { storeFiles } from "../hooks/lib/store-open.ts";
import { textDue } from "../daemon/text-fill.ts";
import { openTextForWrite, sessionTextOn, sessionTextPath } from "../daemon/text-store.ts";
import { announceSessionText } from "./session-text.ts";

// Non-interactive. Once per run it installs the tool's packages and, in a
// clone, rebuilds a dashboard not built for this version. Every repair runs
// under its project's repair lock; `--all` repairs every registered project.
// Of config.json it updates only vendored_version, a missing codex and a missing
// name, and it moves clone_root to config.local.json; it removes group and other
// access from .crank/ and its stores, brings code.db's file facts current and
// deletes the retired anatomy files, announces session text once and starts the
// daemon for digested sessions that lack their text; a `config.local.json` that
// does not parse fails the repair.
// Exits 1 when any repair failed, after every step has run. src/cli/install.ts → ITEMS holds
// the per-item repair rules.

export async function run(args: string[]): Promise<number> {
  printUpdateNotice();
  const { flags } = parseArgs(args, COMMANDS.upgrade.value);
  if (flags.all === true) {
    const toolFailed = upgradeTool();
    return (await repairAll()) === 1 || toolFailed ? 1 : 0;
  }
  const project = openProject();
  if (!project) return 1;
  const toolFailed = upgradeTool();
  const repaired = await repairProject(project.root, { heading: false });
  if (repaired === "busy") {
    console.error(
      `crank-mem: another crank-mem run is repairing ${project.root}; run crank-mem upgrade again when it finishes`,
    );
  }
  return repaired !== "ok" || toolFailed ? 1 : 0;
}

/**
 * Installs the tool's packages (production only for an installed copy), moves
 * the crank home's preferences.md into preferences.db and, in a clone, rebuilds
 * a dashboard not built for this version. A package or dashboard failure costs
 * search by meaning or the dashboard, not the upgrade; true when the
 * preferences move failed.
 */
export function upgradeTool(): boolean {
  const fromInstalledCopy = installedCopy();
  // A pull can change package.json at the same version.
  const installed = installPackages(REPO_ROOT, { production: fromInstalledCopy });
  if (!installed.ok) console.error(`crank-mem: could not install packages (${installed.detail})`);
  const preferencesFailed = importPreferencesFile();
  // An installed copy ships its dashboard build.
  if (fromInstalledCopy) return preferencesFailed;
  if (!dashboardCurrent(path.join(dashboardDir(), "dist"), cliVersion())) {
    const { error } = setUpDashboard();
    if (error) console.error(error);
  }
  return preferencesFailed;
}

/** Moves `<crank home>/preferences.md` into `preferences.db`, printing its line; true when the move failed. */
function importPreferencesFile(): boolean {
  const result = importPreferences();
  if (result.status === "failed") {
    console.error(failedLine("preferences.md", "preferences.db", result.error));
    return true;
  }
  if (result.status === "moved") console.log(movedLine("preferences.md", "preferences.db", result));
  return false;
}

/** The lock every repair holds on its project, so two repairs of one project never overlap. */
export const REPAIR_LOCK_FILE = "repair.lock";

/** The files the anatomy kept before code.db; `upgrade` deletes them. */
const RETIRED_ANATOMY_FILES = ["anatomy.md", "anatomy-index.json", "anatomy-index.lock"];

/**
 * Repairs the project at `root` under its repair lock; `"missing"` when it has
 * no config, `"busy"` when the lock is not won within the CLI budget. With
 * `heading`, the repair first prints the root it repairs.
 */
export async function repairProject(
  root: string,
  opts: { heading: boolean },
): Promise<"ok" | "failed" | "busy" | "missing"> {
  const crankDir = path.join(root, CRANK_DIR);
  if (!fs.existsSync(path.join(crankDir, CONFIG_FILE))) return "missing";
  if (brokenLocalConfig(crankDir)) return "failed";
  // A lock file that cannot be created throws here too, so its error is printed rather than read as busy.
  let result: "ok" | "failed" | null;
  try {
    // withLock's callback is synchronous, so the whole repair stays inside it.
    result = withLock(
      crankDir,
      CLI_LOCK_BUDGET_MS,
      () => {
        if (opts.heading) console.log(`crank-mem: repairing ${root}`);
        return repairSync(root, crankDir) ? "failed" : "ok";
      },
      REPAIR_LOCK_FILE,
    );
  } catch (err) {
    console.error(`crank-mem: could not repair ${root} (${errorMessage(err)})`);
    result = "failed";
  }
  if (result === null) return "busy";
  refreshCodeFacts(root, crankDir);
  removeRetiredFiles(crankDir);
  restrictStoreModes(root, crankDir);
  sessionTextStep(root, crankDir);
  return result;
}

/**
 * Opens an existing `sessions.db` to write while session text is on, so an older file is cut; then, for a
 * project with digests on, announces session text until `sessionTextAnnounced` and starts the daemon when
 * `textDue`. A throw costs only this step.
 */
function sessionTextStep(root: string, crankDir: string): void {
  try {
    if (fs.existsSync(sessionTextPath(root)) && sessionTextOn(root)) {
      const opened = openTextForWrite(root);
      if (opened.status === "open") opened.store.close();
    }
    const config = loadConfig(crankDir);
    if (!config.digest) return;
    if (!sessionTextAnnounced(storeDir(root))) announceSessionText(root, "upgrade");
    if (readStopState() === null && textDue(root)) ensureDaemon(config);
  } catch (err) {
    console.error(`crank-mem: session text check skipped (${errorMessage(err)})`);
  }
}

/**
 * Brings code.db's file facts current, saying so only when the refresh changed something. A throw, an unreadable store or one busy past its
 * timeout costs only this step, never the repair's result or a later project of `--all`.
 */
function refreshCodeFacts(root: string, crankDir: string): void {
  try {
    const config = loadConfig(crankDir);
    const facts = writeFileFacts(root, config);
    if (facts.status === "busy") console.error("crank-mem: code.db busy, scan skipped");
    else if (facts.status === "failed")
      console.error(`crank-mem: could not scan (${facts.reason})`);
    else {
      if (facts.changed) console.log(scanCompleteLine(facts.files));
      startParsing(config, facts.pending);
    }
  } catch (err) {
    console.error(`crank-mem: could not scan (${errorMessage(err)})`);
  }
}

/** Removes group and other access from .crank/, the folder holding its stores (a linked worktree's main checkout's) and the stores. */
function restrictStoreModes(root: string, crankDir: string): void {
  restrictToOwner(crankDir);
  restrictToOwner(storeDir(root));
  for (const store of [memoryPath(root), sessionTextPath(root)])
    for (const file of storeFiles(store)) restrictToOwner(file);
}

/** Deletes the retired anatomy files that exist and says so; the line adds the git note in commit mode. */
function removeRetiredFiles(crankDir: string): void {
  try {
    const present = RETIRED_ANATOMY_FILES.filter((name) =>
      fs.existsSync(path.join(crankDir, name)),
    );
    if (present.length === 0) return;
    for (const name of present) fs.rmSync(path.join(crankDir, name), { force: true });
    const commit = loadConfig(crankDir).git === "commit";
    console.log(
      `crank-mem: removed the retired anatomy files (${RETIRED_ANATOMY_FILES.join(", ")}).` +
        (commit ? " git will show them as deleted." : ""),
    );
  } catch (err) {
    console.error(`crank-mem: could not remove the retired anatomy files (${errorMessage(err)})`);
  }
}

/** Repairs every registered project in registry order; 1 when any repair failed. */
export async function repairAll(): Promise<number> {
  let status = 0;
  for (const root of registeredRoots()) {
    const result = await repairProject(root, { heading: true });
    if (result === "missing") console.log(`${root}: missing, skipped`);
    else if (result === "busy") console.log(`${root}: busy, skipped`);
    else if (result === "failed") status = 1;
  }
  return status;
}

/** The repair of one opened project, printing its report; true when any repair failed. */
function repairSync(root: string, crankDir: string): boolean {
  const config = loadConfig(crankDir);
  const current = cliVersion();

  // Every repair runs at any version, so an install already at the current
  // version still converges.

  // Keys config.json holds as written; a read or parse failure counts as none.
  const raw = readJsonObject(path.join(crankDir, CONFIG_FILE)) ?? {};

  // An install from before clone_root existed, or one whose clone has moved, is
  // at the current version but cannot report drift — so a same-version upgrade
  // repairs the field instead of waiting for the next release to arm the check.
  // A clone_root still in config.json moves to config.local.json on the save.
  const tool = toolRoot();
  if (config.clone_root !== tool || "clone_root" in raw) {
    config.clone_root = tool;
    saveConfig(crankDir, config);
  }

  // A config from before `codex` and `name` existed records the choice its wiring
  // implies and the default name; a name already written stays, valid or not.
  if (!("name" in raw)) config.name = projectName(root);
  // An id is written once and never replaced; an invalid one is dropped and replaced here.
  const idLines: string[] = [];
  if (config.invalidId !== undefined)
    idLines.push(`  ignored invalid config.json id "${config.invalidId.slice(0, 64)}"`);
  let idWritten = false;
  if (config.id === "") {
    const computed = computeProjectId(root);
    if ("id" in computed) {
      config.id = computed.id;
      config.local_only = computed.localOnly;
      idWritten = true;
    } else idLines.push(`  project id unavailable: ${computed.unavailable}`);
  }
  const stamped = { ...config, codex: resolveCodex(root, config) };
  if (idWritten || !("codex" in raw && "name" in raw)) saveConfig(crankDir, stamped);

  // Created on first use, so an upgrade that changes nothing leaves no backup.
  let backupDir: string | null = null;
  const ensureBackupDir = () => (backupDir ??= newBackupDir(crankDir));

  const prev = stamped.vendored_version;
  const repaired = repairInstall({ root, crankDir, config: stamped, backupDir: ensureBackupDir });
  printReport(repaired);

  for (const line of idLines) console.log(line);
  const migration = migrateStore(root);
  reportMigration(migration);
  reportOrphans(migration);
  const imported = importCerebrumFile(root, crankDir);

  reportVersion(prev, stamped.vendored_version, current);
  return repaired.failed || imported;
}

/** Says the install was already current, or that its vendored hooks moved to `current`. */
function reportVersion(prev: string, vendored: string, current: string): void {
  if (prev === current) console.log(`crank-mem: already at ${current} — nothing else to do.`);
  else if (vendored === current)
    console.log(`crank-mem: upgraded vendored hooks ${prev} → ${current}`);
}

/**
 * Moves `.crank/cerebrum.md` into `memory.db`, or recovers it from git history when it is missing,
 * printing the line; true when the move failed.
 */
function importCerebrumFile(root: string, crankDir: string): boolean {
  const file = ".crank/cerebrum.md";
  const result = importCerebrum(root, crankDir);
  if (result.status === "none") {
    const recovered = recoverCerebrum(root, crankDir);
    if (recovered.status === "failed") {
      console.error(failedLine(file, "memory.db", recovered.error));
      return true;
    }
    if (recovered.status === "moved")
      console.log(movedLine(`${file} (git ${recovered.sha.slice(0, 12)})`, "memory.db", recovered));
    return false;
  }
  if (result.status === "failed") {
    console.error(failedLine(file, "memory.db", result.error));
    return true;
  }
  const commit = loadConfig(crankDir).git === "commit";
  console.log(
    movedLine(file, "memory.db", result) + (commit ? " git will show the file as deleted." : ""),
  );
  return false;
}
