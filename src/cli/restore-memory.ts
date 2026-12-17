import * as fs from "node:fs";
import * as path from "node:path";
import { BACKUPS_DIR } from "../hooks/lib/cerebrum-files.ts";
import { errorMessage } from "../hooks/lib/config.ts";
import { memoryPath, migrateStore, restoreMemory } from "../hooks/lib/memory.ts";
import { SCHEMA_VERSION } from "../hooks/lib/memory-schema.ts";
import { PREFERENCES_SCHEMA_VERSION, preferencesPath } from "../hooks/lib/preferences-store.ts";
import { latestSnapshot, snapshotDir } from "../hooks/lib/store-upkeep.ts";
import { parseArgs } from "./args.ts";
import { failedLine, importCerebrumCopy, IMPORTED_DIR, movedLine } from "./import-cerebrum.ts";
import { openNearestProject, reportMigration } from "./project.ts";

// Puts a memory.db snapshot back, or with --user a preferences.db snapshot: the named file, or the newest snapshot.
// The current store is saved as a snapshot first, so a restore can be undone. A snapshot older than
// version 8 holds no bullets, so the copies `upgrade` set aside are imported again after its migration.

const BULLETS_SCHEMA = 8;
const CEREBRUM_COPY = /^cerebrum-\d.*\.md$/;

/** Imports each `cerebrum-<stamp>.md` under backups/imported/, oldest name first, printing a line per copy. */
function replayCopies(root: string, crankDir: string): void {
  const dir = path.join(crankDir, BACKUPS_DIR, IMPORTED_DIR);
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((name) => CEREBRUM_COPY.test(name));
  } catch {
    return;
  }
  for (const name of names.sort()) {
    const result = importCerebrumCopy(root, path.join(dir, name));
    if (result.status === "moved")
      console.log(movedLine(".crank/cerebrum.md", "memory.db", result));
    else if (result.status === "failed")
      console.error(failedLine(".crank/cerebrum.md", "memory.db", result.error));
  }
}

/** Restores `storeFile` from `named` or its newest snapshot, printing the outcome; false when it printed an error. */
async function restoreFrom(
  storeFile: string,
  maxVersion: number,
  named: string | undefined,
): Promise<boolean> {
  const source =
    named !== undefined ? path.resolve(process.cwd(), named) : latestSnapshot(storeFile)?.file;
  if (source === undefined) {
    console.error(`crank-mem: no snapshot in ${snapshotDir(storeFile)}.`);
    return false;
  }
  let result: Awaited<ReturnType<typeof restoreMemory>>;
  try {
    result = await restoreMemory(storeFile, source, maxVersion);
  } catch (err) {
    console.error(`crank-mem: cannot restore: ${errorMessage(err)}.`);
    return false;
  }
  if (result.status !== "restored") {
    console.error(
      result.status === "invalid"
        ? `crank-mem: cannot restore from ${source}: ${result.detail}`
        : `crank-mem: cannot restore: ${result.detail}.`,
    );
    if (result.status !== "invalid" && result.savedAs !== null)
      console.log(`  the store was saved first at ${result.savedAs}`);
    return false;
  }
  console.log(`restored ${path.basename(storeFile)} from ${source}`);
  if (result.savedAs !== null) console.log(`  the previous store is at ${result.savedAs}`);
  return true;
}

export async function run(args: string[]): Promise<number> {
  const { flags, rest } = parseArgs(args, []);
  if (flags.user === true) {
    return (await restoreFrom(preferencesPath(), PREFERENCES_SCHEMA_VERSION, rest[0])) ? 0 : 1;
  }
  const project = openNearestProject();
  if (project === null) return 1;
  if (!(await restoreFrom(memoryPath(project.root), SCHEMA_VERSION, rest[0]))) return 1;
  const migration = migrateStore(project.root);
  reportMigration(migration);
  if (migration.status === "migrated" && migration.from < BULLETS_SCHEMA)
    replayCopies(project.root, project.crankDir);
  return 0;
}
