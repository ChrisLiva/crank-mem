import * as path from "node:path";
import type * as sqlite from "node:sqlite";
import { readCodeDb } from "./code-db.ts";
import { CRANK_DIR, loadConfig } from "./config.ts";
import { commitAtOrBefore, type GitBudget } from "./git-changes.ts";
import { byCodeUnit } from "./indexable.ts";
import { readStore, readStoreSync, type MemoryReader } from "./memory.ts";
import { projectName } from "./owner.ts";
import { installedStores, projectResolver } from "./registry.ts";

// The projects a root reaches. Search and citations follow the links a project's own store holds;
// contract pairing also follows the stores that link back.

type Project = { name: string; root: string };

// How long a read of a root's code.db or store waits on a writer, the session's own project
// included; every caller names a wait by purpose and never passes milliseconds.
const SHORT_WAIT_MS = 100;
const LONG_WAIT_MS = 500;
export type Wait = "short" | "long";

/** `readCodeDb` over `root`'s `code.db`, the session's own project included, at the wait named. */
export function readCodeWithin<T>(
  root: string,
  fn: (db: sqlite.DatabaseSync | null) => T,
  wait: Wait = "short",
): T {
  return readCodeDb(root, fn, wait === "short" ? SHORT_WAIT_MS : LONG_WAIT_MS);
}

/**
 * `readCodeDb` over `root`'s `code.db` from a session running in `session`: the session's own
 * project waits `readCodeDb`'s default, another project the short wait.
 */
export function readCodeFrom<T>(
  session: string,
  root: string,
  fn: (db: sqlite.DatabaseSync | null) => T,
): T {
  return root === session ? readCodeDb(root, fn) : readCodeWithin(root, fn);
}

/** `readStore` over `root`'s store, the session's own project included, at the short wait. */
export function readStoreWithin<T>(root: string, fn: (memory: MemoryReader) => T | Promise<T>) {
  return readStore(root, fn, SHORT_WAIT_MS);
}

/**
 * The commit a citation anchors at: a stored commit anchors only in the repo it came from, so a
 * citation into another project, or a home citation with no stored commit, takes the commit its
 * latest date falls on in that project's repo. Null when no budget or date allows asking git.
 */
export function anchorIn(
  at: { home: string; root: string; sha: string | null; endMs: number | null },
  budget: GitBudget | null,
): string | null {
  return (
    (at.root === at.home ? at.sha : null) ??
    (budget && at.endMs !== null ? commitAtOrBefore(at.root, at.endMs, budget) : null)
  );
}

/**
 * The store's linked projects (`Memory` → `links`) that resolve to an installed root, each root once, by its
 * current name, in name order.
 */
export function linkedProjects(memory: MemoryReader): Project[] {
  const refs = memory.links();
  if (refs.length === 0) return [];
  const resolve = projectResolver();
  const found = new Map<string, Project>();
  for (const ref of refs) {
    const root = resolve(ref);
    if (root !== null && !found.has(root)) found.set(root, { name: projectName(root), root });
  }
  return [...found.values()].sort(
    (a, b) => byCodeUnit(a.name, b.name) || byCodeUnit(a.root, b.root),
  );
}

/** `linkedProjects` of the project's store; none when the store cannot be read. */
export function linkedProjectsOf(root: string): Project[] {
  const links = readStoreSync(root, linkedProjects);
  return links.status === "open" ? links.value : [];
}

/**
 * The root a linked project's stored name resolves to: first through the id its link row holds and
 * the registry, so a project renamed since the link was stored is found under its stored name. The
 * home store's links are read on the first lookup.
 */
export function linkRoots(home: string): (name: string) => string | undefined {
  let stored: Map<string, string> | undefined;
  return (name) => {
    if (!stored) {
      stored = new Map();
      const read = readStoreSync(home, (memory) => memory.links());
      const resolve = projectResolver();
      for (const ref of read.status === "open" ? read.value : []) {
        const root = resolve(ref);
        if (root !== null && !stored.has(ref.name)) stored.set(ref.name, root);
      }
    }
    return stored.get(name);
  };
}

const MAX_LINKED = 3;

// One process run reads the project registry and every store's links once per root.
const peerMemo = new Map<string, Project[]>();

/**
 * The projects `root` links, plus the installed projects whose store links `root` (by id when the link
 * and `root`'s config both hold one, else by name); each once, by name, the first MAX_LINKED.
 */
export function contractPeers(root: string): Project[] {
  const known = peerMemo.get(root);
  if (known) return known;
  const found = new Map<string, Project>();
  for (const linked of linkedProjectsOf(root)) found.set(linked.root, linked);
  const name = projectName(root);
  const { id } = loadConfig(path.join(root, CRANK_DIR));
  const linksRoot = (link: { name: string; id: string | null }) =>
    link.id !== null && id !== "" ? link.id === id : link.name === name;
  for (const store of installedStores()) {
    if (found.has(store.root)) continue;
    const links = readStoreSync(store.root, (memory) => memory.links());
    if (links.status === "open" && links.value.some(linksRoot)) {
      found.set(store.root, { name: projectName(store.root), root: store.root });
    }
  }
  found.delete(root);
  const peers = [...found.values()].sort((a, b) => byCodeUnit(a.name, b.name)).slice(0, MAX_LINKED);
  peerMemo.set(root, peers);
  return peers;
}
