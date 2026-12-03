import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { errorMessage } from "../hooks/lib/config.ts";
import { storeVersion } from "../hooks/lib/memory.ts";
import { preferencesPath, preferencesVersion } from "../hooks/lib/preferences-store.ts";
import { registeredRoots } from "../hooks/lib/registry.ts";
import { parseArgs, stringFlag } from "./args.ts";
import { COMMANDS } from "./commands.ts";
import {
  currentLauncher,
  fetchRelease,
  locked,
  makeCurrent,
  prepareVersion,
  pruneVersions,
} from "./tool-install.ts";
import { checkNow, recheckIfBehind, writeUpdateState } from "./updates.ts";
import { cliVersion, newer, versionsDir } from "./version.ts";

// Going back to an older version, by either command, first checks that no
// registered store's schema is newer than it.

/** Runs `upgrade --all` through the `current` link, so the repair runs the version just activated. */
function repairFromCurrent(): number {
  const result = spawnSync(currentLauncher(), ["upgrade", "--all"], {
    stdio: "inherit",
    env: process.env,
  });
  return result.status ?? 1;
}

type Blockers =
  | { ok: true }
  | { ok: false; roots: string[]; preferences: boolean }
  | { ok: false; unreadable: true };

/** The N in the `export const <name> = N;` line of the file at `file`; null when it has none or cannot be read. */
function declaredVersion(file: string, name: string): number | null {
  try {
    const match = new RegExp(`export const ${name} = (\\d+);`).exec(fs.readFileSync(file, "utf-8"));
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

/**
 * Whether the preferences store on disk is newer than the copy at `lib` reads; null when the copy
 * cannot say. A copy with no preferences-store.ts predates the store, and no store on disk blocks nothing.
 */
function preferencesBlock(lib: string): boolean | null {
  const onDisk = preferencesVersion();
  const file = path.join(lib, "preferences-store.ts");
  if (onDisk === null || !fs.existsSync(file)) return false;
  const target = declaredVersion(file, "PREFERENCES_SCHEMA_VERSION");
  return target === null ? null : onDisk > target;
}

/** The registered roots whose memory.db schema, and whether the preferences store's, is newer than the copy at `targetDir` reads. */
function schemaBlockers(targetDir: string): Blockers {
  const lib = path.join(targetDir, "src/hooks/lib");
  const target = declaredVersion(path.join(lib, "memory-schema.ts"), "SCHEMA_VERSION");
  const preferences = preferencesBlock(lib);
  if (target === null || preferences === null) return { ok: false, unreadable: true };
  const roots = registeredRoots().filter((root) => {
    const v = storeVersion(root);
    // A store that is not a database, the older version reports itself.
    return v !== null && v > target;
  });
  return roots.length === 0 && !preferences ? { ok: true } : { ok: false, roots, preferences };
}

/** Prints why going back to `version` at `dir` is refused; true when it is. */
function refuseOlder(version: string, dir: string): boolean {
  const blockers = schemaBlockers(dir);
  if (blockers.ok) return false;
  if ("unreadable" in blockers) {
    console.error(
      `crank-mem: cannot read the schema version of ${version}; staying on ${cliVersion()}`,
    );
    return true;
  }
  const { roots, preferences } = blockers;
  console.error(
    [
      `crank-mem: cannot go back to ${version}: these stores are newer than ${version} reads:`,
      ...roots.map((root) => `  ${root}`),
      ...(preferences ? [`  ${preferencesPath()}`] : []),
      ...(roots.length > 0
        ? ["Restore an older snapshot in each project with crank-mem restore-memory."]
        : []),
      ...(preferences
        ? ["Restore an older snapshot of the preferences with crank-mem restore-memory --user."]
        : []),
      `Or stay on ${cliVersion()}.`,
    ].join("\n"),
  );
  return true;
}

/** The highest installed version below the running one, null when there is none. */
function previousVersion(): string | null {
  let best: string | null = null;
  for (const entry of fs.readdirSync(versionsDir())) {
    if (entry.startsWith(".") || !newer(cliVersion(), entry)) continue;
    if (best === null || newer(entry, best)) best = entry;
  }
  return best;
}

async function update(tag: string | null): Promise<number> {
  const fetched = await fetchRelease(tag);
  if (!fetched.ok) {
    console.error(`crank-mem: could not update (${fetched.detail})`);
    return 1;
  }
  const { version, dir } = fetched;
  if (version === cliVersion()) {
    console.log(`crank-mem: already at ${version}`);
    return 0;
  }
  if (newer(cliVersion(), version) && refuseOlder(version, dir)) return 1;
  const prepared = prepareVersion(dir);
  if (!prepared.ok) {
    console.error(`crank-mem: could not install ${version} (${prepared.detail})`);
    return 1;
  }
  if (!makeCurrent(version, cliVersion())) return 1;
  await recheckIfBehind(version);
  try {
    for (const removed of pruneVersions([version, cliVersion()])) {
      console.log(`crank-mem: removed ${removed}`);
    }
  } catch (err) {
    console.error(`crank-mem: could not remove old versions (${errorMessage(err)})`);
  }
  return repairFromCurrent();
}

async function rollback(): Promise<number> {
  const version = previousVersion();
  if (version === null) {
    console.error("crank-mem: no previous version to roll back to");
    return 1;
  }
  const dir = path.join(versionsDir(), version);
  if (refuseOlder(version, dir)) return 1;
  const prepared = prepareVersion(dir);
  if (!prepared.ok) {
    console.error(`crank-mem: could not install ${version} (${prepared.detail})`);
    return 1;
  }
  if (!makeCurrent(version, cliVersion())) return 1;
  return repairFromCurrent();
}

/** `--check`: fetches the latest release now and reports it against the running version. */
async function check(): Promise<number> {
  const state = await checkNow();
  if (state.error !== null || state.latest === null) {
    console.error(`crank-mem: could not check for a release (${state.error})`);
    return 1;
  }
  console.log(`crank-mem: installed ${cliVersion()}, latest ${state.latest.version}`);
  return 0;
}

/** `on` → true, `off` → false, absent → undefined, anything else → null. */
function onOff(value: string | boolean | undefined): boolean | undefined | null {
  if (value === undefined) return undefined;
  return value === "on" ? true : value === "off" ? false : null;
}

/** `--auto` / `--check-daily`: records the settings in update.json and nothing else. */
function saveSettings(
  autoFlag: string | boolean | undefined,
  dailyFlag: string | boolean | undefined,
): number {
  const auto = onOff(autoFlag);
  const checkDaily = onOff(dailyFlag);
  if (auto === null || checkDaily === null) {
    console.error(
      `crank-mem: --auto and --check-daily take on or off\n${COMMANDS["self-update"].usage}`,
    );
    return 1;
  }
  const state = writeUpdateState({
    ...(auto === undefined ? {} : { auto }),
    ...(checkDaily === undefined ? {} : { checkDaily }),
  });
  console.log(
    `crank-mem: auto update ${state.auto ? "on" : "off"}, daily check ${state.checkDaily ? "on" : "off"}`,
  );
  return 0;
}

export async function runRollback(_args: string[]): Promise<number> {
  return locked("roll back", rollback);
}

export async function runSelfUpdate(args: string[]): Promise<number> {
  const { usage, value } = COMMANDS["self-update"];
  const { flags } = parseArgs(args, value);
  const settings = flags.auto !== undefined || flags["check-daily"] !== undefined;
  const modes = [flags.to !== undefined, flags.check === true, settings].filter(Boolean).length;
  if (modes > 1) {
    console.error(`crank-mem: --to, --check and the settings flags run alone\n${usage}`);
    return 1;
  }
  if (flags.check) return check();
  if (settings) return saveSettings(flags.auto, flags["check-daily"]);
  const tag = stringFlag(flags.to);
  if (tag === null) {
    console.error(`crank-mem: --to needs a release tag, such as v1.2.3\n${usage}`);
    return 1;
  }
  return locked("update", () => update(tag ?? null));
}
