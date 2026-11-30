import * as path from "node:path";
import { ownedPath } from "../hooks/lib/hook-io.ts";
import {
  parseHandle,
  type DigestInput,
  type DigestSummary,
  type NewObservation,
  type ProjectRef,
} from "../hooks/lib/memory.ts";
import { byCodeUnit } from "../hooks/lib/indexable.ts";
import { projectName, type Owner } from "../hooks/lib/owner.ts";
import { projectRefOf } from "../hooks/lib/registry.ts";
import type { Digest, Shown } from "./digest-prompt.ts";

// Split one digest across the stores that own its files: each owning project gets a copy of an observation
// with its own paths, and the other owners' paths as refs.

export type Share = {
  root: string;
  observations: NewObservation[];
  proposals: DigestInput["proposals"];
  stale: DigestInput["stale"];
};
/** An observation no entry-owned file cites: its copy for the entry store, kept when no `owners` store holds it. */
type Fallback = { owners: string[]; observation: NewObservation };
export type EntryShare = Share & {
  summary: DigestSummary;
  links: ProjectRef[];
  fallbacks: Fallback[];
};

type Files = { read: Set<string>; modified: Set<string> };

/** The session's project, the directory the session started in, and the paths its tool calls name. */
export type Session = { projectRoot: string; cwd: string; paths: string[] };

/**
 * Where a path the model wrote lies. A relative one lies under the start directory when a tool call names that
 * file, else at the one tool-call path it ends (a name copied from a command run after a `cd`), else under the
 * start directory.
 */
function placed(p: string, session: Session): string {
  const fromStart = path.resolve(session.cwd, p);
  if (path.isAbsolute(p)) return fromStart;
  const called = new Set(session.paths.map((t) => path.resolve(session.cwd, t)));
  if (called.has(fromStart)) return fromStart;
  const tail = path.sep + path.normalize(p);
  const ending = [...called].filter((t) => t.endsWith(tail));
  return ending.length === 1 ? ending[0]! : fromStart;
}

/** Each owning root's files among the observation's paths, roots in first-cited order, each list deduped. */
function ownedFiles(
  o: Digest["observations"][number],
  session: Session,
  ownerOf: (p: string) => Owner,
): Map<string, Files> {
  const byRoot = new Map<string, Files>();
  const add = (paths: string[], kind: keyof Files) => {
    for (const p of paths) {
      const owned = ownedPath(ownerOf(placed(p, session)));
      if (owned === null) continue;
      let files = byRoot.get(owned.root);
      if (files === undefined)
        byRoot.set(owned.root, (files = { read: new Set(), modified: new Set() }));
      files[kind].add(owned.rel);
    }
  };
  add(o.files_read, "read");
  add(o.files_modified, "modified");
  return byRoot;
}

/** Each owning root's named symbols of one observation, paths relative to that root; `qualified` is the name as written. */
function ownedSymbols(
  o: Digest["observations"][number],
  session: Session,
  ownerOf: (p: string) => Owner,
  refOf: (root: string) => ProjectRef,
): Map<string, NonNullable<NewObservation["symbols"]>> {
  const byRoot = new Map<string, NonNullable<NewObservation["symbols"]>>();
  for (const { file, name } of o.symbols ?? []) {
    const owned = ownedPath(ownerOf(placed(file, session)));
    if (owned === null) continue;
    const symbols = byRoot.get(owned.root) ?? [];
    symbols.push({ projectId: refOf(owned.root).id, path: owned.rel, qualified: name });
    byRoot.set(owned.root, symbols);
  }
  return byRoot;
}

/** Every other owner's files of one observation, as refs by project name and id. */
function refsBeside(
  files: Map<string, Files>,
  owner: string,
  refOf: (root: string) => ProjectRef,
): NewObservation["refs"] {
  return [...files]
    .filter(([other]) => other !== owner)
    .flatMap(([other, f]) => {
      const { name, id } = refOf(other);
      const ref = { project: name, projectId: id };
      return [
        ...[...f.read].map((p) => ({ ...ref, path: p, kind: "read" as const })),
        ...[...f.modified].map((p) => ({ ...ref, path: p, kind: "modified" as const })),
      ];
    });
}

/** The store and row id a stale `handle` names when the input showed that row; the entry's own name counts as `#`. */
function shownRow(
  handle: string,
  root: string,
  shown: Map<string, Shown>,
): { root: string; id: number } | null {
  const h = parseHandle(handle);
  if (h === null) return null;
  const s = shown.get(h.project === projectName(root) ? "" : h.project);
  return s?.ids.includes(h.id) ? { root: s.root, id: h.id } : null;
}

/**
 * Each owning root's observation copies, the entry's first, the other projects an observation modifies, and a
 * fallback for each observation that only other projects' files cite.
 */
function copiesByOwner(
  output: Digest,
  entry: Session,
  ownerOf: (p: string) => Owner,
  refOf: (root: string) => ProjectRef,
): {
  copies: Map<string, NewObservation[]>;
  links: Map<string, ProjectRef>;
  fallbacks: Fallback[];
} {
  const root = entry.projectRoot;
  const copies = new Map<string, NewObservation[]>([[root, []]]);
  const links = new Map<string, ProjectRef>();
  const fallbacks: Fallback[] = [];
  for (const o of output.observations) {
    const base = { type: o.type, title: o.title, narrative: o.narrative, facts: o.facts };
    const files = ownedFiles(o, entry, ownerOf);
    const symbols = ownedSymbols(o, entry, ownerOf, refOf);
    const unowned = { ...base, filesRead: [], filesModified: [] };
    if (files.size === 0) copies.get(root)!.push({ ...unowned, refs: [] });
    else if (!files.has(root))
      fallbacks.push({
        owners: [...files.keys()],
        observation: { ...unowned, refs: refsBeside(files, root, refOf) },
      });
    for (const [owner, own] of files) {
      if (owner !== root && own.modified.size > 0) links.set(owner, refOf(owner));
      const copy = { ...base, filesRead: [...own.read], filesModified: [...own.modified] };
      copies.set(owner, [
        ...(copies.get(owner) ?? []),
        { ...copy, refs: refsBeside(files, owner, refOf), symbols: symbols.get(owner) ?? [] },
      ]);
    }
  }
  return { copies, links, fallbacks };
}

/**
 * The entry project's share and one share per other project that gets an observation copy, a proposal or a
 * stale flag, by project name. A proposal goes to the listed project its `project` names, else to the entry; a
 * stale flag goes to the store whose shown row its handle names.
 */
export function route(
  output: Digest,
  entry: Session,
  shown: Map<string, Shown>,
  ownerOf: (p: string) => Owner,
): { entry: EntryShare; others: Share[] } {
  const root = entry.projectRoot;
  const refs = new Map<string, ProjectRef>();
  const refOf = (r: string) => {
    let ref = refs.get(r);
    if (ref === undefined) refs.set(r, (ref = projectRefOf(r)));
    return ref;
  };
  const nameOf = (r: string) => refOf(r).name;
  const { copies, links, fallbacks } = copiesByOwner(output, entry, ownerOf, refOf);
  const shares = new Map<string, Share>();
  const shareOf = (r: string) => {
    let share = shares.get(r);
    if (share === undefined)
      shares.set(r, (share = { root: r, observations: [], proposals: [], stale: [] }));
    return share;
  };
  for (const [r, observations] of copies) shareOf(r).observations = observations;
  for (const { kind, bullet, project } of output.proposals)
    shareOf(shown.get(project)?.root ?? root).proposals.push({ kind, bullet });
  for (const f of output.stale) {
    const row = shownRow(f.id, root, shown);
    if (row !== null) shareOf(row.root).stale.push({ id: row.id, reason: f.reason });
  }
  return {
    entry: {
      ...shareOf(root),
      summary: output.summary,
      links: [...links.values()].sort((a, b) => byCodeUnit(a.name, b.name)),
      fallbacks,
    },
    others: [...shares.values()]
      .filter((s) => s.root !== root)
      .sort((a, b) => byCodeUnit(nameOf(a.root), nameOf(b.root)) || byCodeUnit(a.root, b.root)),
  };
}
