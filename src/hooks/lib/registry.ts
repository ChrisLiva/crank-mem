import * as path from "node:path";
import { CRANK_DIR, loadConfig, readJsonObject } from "./config.ts";
import { byCodeUnit } from "./indexable.ts";
import type { MemoryReader, ProjectRef } from "./memory.ts";
import { isInstalled, projectName, worktreeMain } from "./owner.ts";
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

type Store = { root: string; storeDir: string; addedAtMs: number };

/**
 * One entry per distinct store over the installed roots: a linked worktree and its main checkout
 * share one, listed under the main checkout and dated by the newest registration among them.
 */
export function installedStores(): Store[] {
  const byDir = new Map<string, Store>();
  for (const e of readEntries().filter((e) => isInstalled(e.root))) {
    const storeDir = path.join(worktreeMain(e.root) ?? e.root, CRANK_DIR);
    const seen = byDir.get(storeDir);
    const addedAtMs = Math.max(e.addedAtMs, seen?.addedAtMs ?? -Infinity);
    byDir.set(storeDir, { root: path.dirname(storeDir), storeDir, addedAtMs });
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

export function rootOfName(name: string): string | null {
  return rootsOfName(name)[0] ?? null;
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

/**
 * A check of whether a stored ref, by name and by id (null when none was stored), reaches an
 * installed project: its name is an installed project's, or its id is held by one's config.
 */
export function refResolver(): (name: string, id: string | null) => boolean {
  const byName = rootsByName();
  const ids = new Set<string>();
  for (const roots of byName.values())
    for (const root of roots) ids.add(loadConfig(path.join(root, CRANK_DIR)).id);
  return (name, id) => byName.has(name) || (id !== null && ids.has(id));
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

/**
 * The store's linked projects (`Memory` → `links`) that resolve to an installed root, each root once, by its
 * current name, in name order.
 */
export function linkedProjects(memory: MemoryReader): { name: string; root: string }[] {
  const refs = memory.links();
  if (refs.length === 0) return [];
  const resolve = projectResolver();
  const found = new Map<string, { name: string; root: string }>();
  for (const ref of refs) {
    const root = resolve(ref);
    if (root !== null && !found.has(root)) found.set(root, { name: projectName(root), root });
  }
  return [...found.values()].sort(
    (a, b) => byCodeUnit(a.name, b.name) || byCodeUnit(a.root, b.root),
  );
}
