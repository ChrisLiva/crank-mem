import * as fs from "node:fs";
import * as path from "node:path";
import { CRANK_DIR, loadConfig, readJsonObject } from "./config.ts";
import type { ProjectRef } from "./memory.ts";
import { isInstalled, projectName, storeDir } from "./owner.ts";
import { crankHome, ensureCrankHome, writeJsonAtomic } from "./user-state.ts";

// The per-user list of project roots, kept at <crank home>/projects.json.
// A registry that cannot be read or written never changes a command's outcome.

export const REGISTRY_FILE = "projects.json";

type Entry = { root: string; addedAtMs: number };

/** The listed entries; a missing or malformed file reads as none. */
function readEntries(): Entry[] {
  const projects = readJsonObject(path.join(crankHome(), REGISTRY_FILE))?.projects;
  if (!Array.isArray(projects)) return [];
  return projects.filter(
    (e: unknown): e is Entry =>
      typeof (e as Entry)?.root === "string" && typeof (e as Entry)?.addedAtMs === "number",
  );
}

function writeEntries(projects: Entry[]): void {
  writeJsonAtomic(path.join(ensureCrankHome(), REGISTRY_FILE), { version: 1, projects });
}

export function registerProject(root: string): void {
  try {
    const entries = readEntries();
    if (entries.some((e) => e.root === root)) return;
    writeEntries([...entries, { root, addedAtMs: Date.now() }]);
  } catch {
    // An unwritable crank home loses the entry; the next session, init or upgrade adds it.
  }
}

export function unregisterProject(root: string): void {
  try {
    const entries = readEntries();
    const kept = entries.filter((e) => e.root !== root);
    if (kept.length !== entries.length) writeEntries(kept);
  } catch {
    // A failed write leaves the root listed until its .crank/config.json is gone
    // or a later uninstall of it writes the registry.
  }
}

export function registeredRoots(): string[] {
  return readEntries().map((e) => e.root);
}

/** The registered roots that still hold a crank-mem install (`.crank/config.json`). */
export function installedRoots(): string[] {
  return registeredRoots().filter(isInstalled);
}

/**
 * True when a checkout sharing `root`'s store has digests on: `root` itself, or a registered
 * installed checkout whose store is the same, such as a linked worktree with its own install.
 */
export function storeDigestsOn(root: string): boolean {
  const dir = realStoreDir(root);
  const checkouts = new Set([root, ...installedRoots().filter((r) => realStoreDir(r) === dir)]);
  return [...checkouts].some((r) => isInstalled(r) && loadConfig(path.join(r, CRANK_DIR)).digest);
}

/** `storeDir` with symlinks resolved: a worktree's main checkout comes from git as a real path. */
function realStoreDir(root: string): string {
  const dir = storeDir(root);
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

type Store = { root: string; storeDir: string; addedAtMs: number };

/**
 * One entry per distinct store over the installed roots: a linked worktree and its main checkout
 * share one, listed under the main checkout and dated by the newest registration among them.
 */
export function installedStores(): Store[] {
  const byDir = new Map<string, Store>();
  for (const e of readEntries().filter((e) => isInstalled(e.root))) {
    const dir = storeDir(e.root);
    const seen = byDir.get(dir);
    const addedAtMs = Math.max(e.addedAtMs, seen?.addedAtMs ?? -Infinity);
    byDir.set(dir, { root: path.dirname(dir), storeDir: dir, addedAtMs });
  }
  return [...byDir.values()];
}

function newestFirst(): string[] {
  return installedStores()
    .sort((a, b) => b.addedAtMs - a.addedAtMs)
    .map((s) => s.root);
}

function rootsByName(): Map<string, string[]> {
  const byName = new Map<string, string[]>();
  for (const root of newestFirst()) {
    const name = projectName(root);
    byName.set(name, [...(byName.get(name) ?? []), root]);
  }
  return byName;
}

/** The roots of the stores named `name`, newest first. */
export function rootsOfName(name: string): string[] {
  return rootsByName().get(name) ?? [];
}

/** `resolveProject` over one read of the registry and the configs, for many refs. */
export function projectResolver(): (ref: ProjectRef) => string | null {
  const roots = newestFirst();
  const byId = new Map<string, string>();
  const byName = new Map<string, string>();
  for (const root of roots) {
    const { id } = loadConfig(path.join(root, CRANK_DIR));
    if (id !== "" && !byId.has(id)) byId.set(id, root);
    const name = projectName(root);
    if (!byName.has(name)) byName.set(name, root);
  }
  return (ref) => (ref.id === null ? undefined : byId.get(ref.id)) ?? byName.get(ref.name) ?? null;
}

/** The root of the newest installed project whose config holds `ref.id`, else the newest named `ref.name`; null when neither. */
export function resolveProject(ref: ProjectRef): string | null {
  return projectResolver()(ref);
}

/** `root` as a store names it: its current name and the id its config holds, null when it holds none. */
export function projectRefOf(root: string): ProjectRef {
  const { id } = loadConfig(path.join(root, CRANK_DIR));
  return { name: projectName(root), id: id === "" ? null : id };
}

/** The id of the newest installed project named `name` whose config holds one, null when none does. */
export function idOfName(name: string): string | null {
  for (const root of rootsOfName(name)) {
    const { id } = loadConfig(path.join(root, CRANK_DIR));
    if (id !== "") return id;
  }
  return null;
}

/** `root`'s name (`owner.ts` → `projectName`), or the first `<name>-2`, `<name>-3`, … no other installed store has. */
export function unusedName(root: string): string {
  const name = projectName(root);
  const others = installedStores().filter((s) => s.root !== root);
  const taken = new Set(others.map((s) => projectName(s.root)));
  if (!taken.has(name)) return name;
  let n = 2;
  while (taken.has(`${name}-${n}`)) n++;
  return `${name}-${n}`;
}
