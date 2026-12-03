import * as fs from "node:fs";
import * as path from "node:path";
import { BACKUPS_DIR } from "../hooks/lib/cerebrum-files.ts";
import { errorMessage } from "../hooks/lib/config.ts";
import { memoryPath, migrateStore, restoreMemory } from "../hooks/lib/memory.ts";
import { latestSnapshot, snapshotDir } from "../hooks/lib/store-upkeep.ts";
import { failedLine, importCerebrumCopy, IMPORTED_DIR, movedLine } from "./import-cerebrum.ts";
import { openNearestProject, reportMigration } from "./project.ts";

// Puts a memory.db snapshot back: the named file, or the newest snapshot.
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

export async function run(args: string[]): Promise<number> {
  const project = openNearestProject();
  if (project === null) return 1;
  const store = memoryPath(project.root);
  const source =
    args[0] !== undefined ? path.resolve(process.cwd(), args[0]) : latestSnapshot(store)?.file;
  if (source === undefined) {
    console.error(`crank-mem: no snapshot in ${snapshotDir(store)}.`);
    return 1;
  }
  let result: Awaited<ReturnType<typeof restoreMemory>>;
  try {
    result = await restoreMemory(project.root, source);
  } catch (err) {
    console.error(`crank-mem: cannot restore: ${errorMessage(err)}.`);
    return 1;
  }
  if (result.status !== "restored") {
    console.error(
      result.status === "invalid"
        ? `crank-mem: cannot restore from ${source}: ${result.detail}`
        : `crank-mem: cannot restore: ${result.detail}.`,
    );
    return 1;
  }
  console.log(`restored memory.db from ${source}`);
  if (result.savedAs !== null) console.log(`  the previous store is at ${result.savedAs}`);
  const migration = migrateStore(project.root);
  reportMigration(migration);
  if (migration.status === "migrated" && migration.from < BULLETS_SCHEMA)
    replayCopies(project.root, project.crankDir);
  return 0;
}
