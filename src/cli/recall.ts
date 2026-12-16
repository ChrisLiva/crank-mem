import * as path from "node:path";
import { EMBED_MODEL, embed, modelPresent } from "../daemon/embedder.ts";
import {
  passageById,
  searchPassages,
  type Passage,
  type PassageHit,
  type PassageQuery,
} from "../daemon/passages.ts";
import { redact } from "../daemon/redact.ts";
import { readText, sessionTextOn } from "../daemon/text-store.ts";
import type { Bullet, BulletKind } from "../hooks/lib/bullet-store.ts";
import { readCodeDb } from "../hooks/lib/code-db.ts";
import { anchorStates } from "../hooks/lib/code-graph.ts";
import { providersOf } from "../hooks/lib/contracts.ts";
import {
  BULLET_TYPES,
  formatBulletLine,
  formatLine,
  localDate,
  parseHandle,
  readStore,
  type MemoryReader,
  type SearchQuery,
} from "../hooks/lib/memory.ts";
import { localUserId } from "../hooks/lib/identity.ts";
import { toPosix } from "../hooks/lib/indexable.ts";
import { normalizedHash } from "../hooks/lib/memory-write.ts";
import { ownerOf, projectName } from "../hooks/lib/owner.ts";
import { linkedProjects, readStoreWithin } from "../hooks/lib/linked.ts";
import { projectResolver, rootsOfName } from "../hooks/lib/registry.ts";
import { readPreferencesSync } from "../hooks/lib/preferences-store.ts";
import { relatedFiles } from "../hooks/lib/related-files.ts";
import { cliActor, recordUsage, type UsageEvent } from "../hooks/lib/usage.ts";
import { crankHome } from "../hooks/lib/user-state.ts";
import {
  isObservationType,
  type Observation,
  type ObservationLine,
  type ObservationType,
  STORE_TEXT,
} from "../hooks/lib/wire.ts";
import { parseArgs, stringFlag } from "./args.ts";
import { COMMANDS } from "./commands.ts";
import { openNearestProject } from "./project.ts";

const KEYWORD_ONLY_NOTE =
  "crank-mem: keyword search only; run `crank-mem setup` for search by meaning.";

/** A missing store is an empty result for search (stdout, exit 0) and an error for the rest. */
async function withMemory(
  root: string,
  missingIsEmpty: boolean,
  fn: (memory: MemoryReader) => number | Promise<number>,
): Promise<number> {
  const r = await readStore(root, fn);
  if (r.status === "open") return r.value;
  const note = STORE_TEXT[r.status].note;
  if (missingIsEmpty && r.status === "missing") {
    console.log(note);
    return 0;
  }
  console.error(note);
  return 1;
}

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;

/** Local midnight of a `YYYY-MM-DD` date, or null when it is not a real calendar date. */
function localMidnight(value: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(y, mo - 1, d);
  if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d) return null;
  return date.getTime();
}

/** The longest query text a search usage line records. */
const QUERY_CHARS = 500;

export async function search(args: string[]): Promise<number> {
  const started = Date.now();
  const { flags, rest } = parseArgs(args, COMMANDS.search.value);
  // An unknown flag is query text, so `search --max-turns` finds that option.
  const known = [...COMMANDS.search.value, ...COMMANDS.search.bool];
  const extra = Object.keys(flags)
    .filter((key) => key !== "" && !known.includes(key))
    .map((key) => `--${key}`);
  const text = [...rest, ...extra].join(" ");
  const usage = () => {
    console.error(COMMANDS.search.usage);
    return 1;
  };
  const [limit, type, since, file, named] = [
    flags.limit,
    flags.type,
    flags.since,
    flags.file,
    flags.project,
  ].map(stringFlag);
  if (!text.trim()) return usage();
  if (limit === null || type === null || since === null || file === null || named === null)
    return usage();
  if (limit !== undefined && !/^[1-9]\d*$/.test(limit)) return usage();
  const kinds = type === undefined ? null : searchKinds(type);
  if (!typeAllowed(type, kinds, file)) return usage();
  const sinceMs = since === undefined ? null : localMidnight(since);
  if (since !== undefined && sinceMs === null) return usage();
  const project = openNearestProject();
  if (!project) return 1;
  const scope = searchScope(project.root, named, file);
  if (typeof scope === "number") return scope;
  return runSearch(project.root, scope, {
    text,
    host: flags["model-host"],
    limit,
    type,
    kinds,
    since,
    sinceMs,
    stale: flags.stale === true,
    started,
  });
}

/** The `--type` value that lists session-text passages alone. */
const TEXT_TYPE = "text";

/** Whether `--type` is absent, a type `searchKinds` knows, or `text` without `--file`. */
function typeAllowed(
  type: string | undefined,
  kinds: SearchKinds | null,
  file: string | undefined,
): boolean {
  if (type === undefined) return true;
  return type === TEXT_TYPE ? file === undefined : kinds !== null;
}

/** What a `--type` value selects: the observation type to search (null for all), whether observations and bullets are searched, and the bullet kind (null for all). */
type SearchKinds = {
  observationType: ObservationType | null;
  observations: boolean;
  bullets: boolean;
  bulletKind: BulletKind | null;
};

/** The kinds `--type` selects: an observation type, or a bullet type (`BULLET_TYPES` read in reverse); null for any other value. */
function searchKinds(type: string): SearchKinds | null {
  if (isObservationType(type)) {
    return { observationType: type, observations: true, bullets: false, bulletKind: null };
  }
  const bulletKind = (Object.keys(BULLET_TYPES) as BulletKind[]).find(
    (kind) => BULLET_TYPES[kind] === type,
  );
  return bulletKind === undefined
    ? null
    : { observationType: null, observations: false, bullets: true, bulletKind };
}

const ALL_KINDS: SearchKinds = {
  observationType: null,
  observations: true,
  bullets: true,
  bulletKind: null,
};

/** A checked search request: the flags as typed, `--since` as local midnight, and when the command started. */
type SearchRequest = {
  text: string;
  host: string | boolean | undefined;
  limit: string | undefined;
  type: string | undefined;
  kinds: SearchKinds | null;
  since: string | undefined;
  sinceMs: number | null;
  stale: boolean;
  started: number;
};

/**
 * Run the search on the scope's stores and print the fused hits, then the lines `shownPassages` picks;
 * `--type text` prints the passage lines alone. `--project` searches the named store alone, so the current
 * store need not open; the current project always gets its usage line, even when the named store will not
 * open.
 */
async function runSearch(current: string, scope: Scope, req: SearchRequest): Promise<number> {
  const { text, sinceMs, stale } = req;
  const host = stringFlag(req.host) ?? undefined;
  const limit = req.limit === undefined ? DEFAULT_LIMIT : Math.min(Number(req.limit), MAX_LIMIT);
  const type = req.type ?? null;
  const searched = scope.only?.root ?? current;
  const event = (mode: SearchEvent["mode"]): SearchEvent => ({
    channel: "search",
    query: redact(text).slice(0, QUERY_CHARS),
    limit,
    type,
    since: req.since ?? null,
    file: scope.file?.rel ?? null,
    stale,
    mode,
    ms: Date.now() - req.started,
  });
  let recorded = false;
  const status = await withMemory(searched, true, async (memory) => {
    const embeddable = memory.hasVectors(EMBED_MODEL);
    const vector = await queryVector(memory, text, host);
    if ((!embeddable && !modelPresent()) || (embeddable && vector === null)) {
      console.error(KEYWORD_ONLY_NOTE);
    }
    if (type === TEXT_TYPE && !sessionTextOn(searched)) console.error(TEXT_OFF_NOTE);
    const lines = shownPassages(memory, searched, scope, req, limit, vector);
    let hits: StoreHit[] = [];
    if (type !== TEXT_TYPE) {
      const { observationType, ...wanted } = req.kinds ?? ALL_KINDS;
      const query = { text, vector, limit, type: observationType, sinceMs, stale, ...wanted };
      hits = await federatedSearch(memory, searched, scope, query);
    }
    for (const hit of hits) {
      console.log(
        hit.kind === "bullet"
          ? formatBulletLine(hit.bullet, hit.handle)
          : hit.name + formatLine(hit.line),
      );
    }
    if (hits.length > 0 && lines.length > 0) console.log();
    printPassages(lines);
    recordSearch(current, hits, lines, event(vector === null ? "keyword" : "hybrid"));
    recorded = true;
    return 0;
  });
  if (!recorded && searched !== current) recordSearch(current, [], [], event("keyword"));
  return status;
}

/** The passage lines a search prints: up to `limit` for `--type text`, `TEXT_LINES` under a search with no `--type` and no `--file`, none otherwise. */
function shownPassages(
  memory: MemoryReader,
  searched: string,
  scope: Scope,
  req: SearchRequest,
  limit: number,
  vector: SearchQuery["vector"],
): PassageLine[] {
  const only = req.type === TEXT_TYPE;
  if (!only && (req.type !== undefined || scope.file !== null)) return [];
  const query = { text: req.text, vector, sinceMs: req.sinceMs, limit: only ? limit : TEXT_LINES };
  return passageLines(memory, searched, scope.only, query);
}

/** One store's search hit: `hash` is its dedupe key; a bullet's `handle` is its whole printed prefix. */
type StoreHit = {
  name: string;
  root: string;
  score: number;
  hash: string;
  createdAtMs: number;
} & (
  | { kind: "observation"; line: ObservationLine }
  | { kind: "bullet"; bullet: Bullet; handle: string }
);

/** The kinds a search reads, beside the query the observation search takes. */
type StoreQuery = SearchQuery & Omit<SearchKinds, "observationType">;

/**
 * The store's observation hits and, unless `--file` or `--stale` narrows the search to observations, its
 * bullet hits, by score with equal scores to the newer row and then to the bullet.
 */
function storeHits(
  memory: MemoryReader,
  name: string,
  root: string,
  query: StoreQuery,
): StoreHit[] {
  const found = query.observations ? memory.search(query) : [];
  const hashes = memory.contentHashes(found.map((hit) => hit.line.id));
  const observations = found.map((hit): StoreHit => ({
    kind: "observation",
    name,
    root,
    ...hit,
    hash: hashes.get(hit.line.id) ?? `${root}#${hit.line.id}`,
    createdAtMs: hit.line.createdAtMs,
  }));
  const withBullets =
    query.bullets && query.files === null && !query.stale && query.bulletKind !== "user_preference";
  const bullets = withBullets
    ? memory
        .searchBullets({
          text: query.text,
          vector: query.vector,
          limit: query.limit,
          kind: query.bulletKind,
          sinceMs: query.sinceMs,
        })
        .map(({ bullet, score }): StoreHit => ({
          kind: "bullet",
          name,
          root,
          score,
          bullet,
          handle: `${name}#b${bullet.id}`,
          hash: normalizedHash(bullet.text),
          createdAtMs: bullet.createdAtMs,
        }))
    : [];
  const rank = (hit: StoreHit) => (hit.kind === "bullet" ? 0 : 1);
  return [...observations, ...bullets].sort(
    (a, b) => b.score - a.score || b.createdAtMs - a.createdAtMs || rank(a) - rank(b),
  );
}

const PAIRED_PATHS = 50;

type Pair = ReturnType<MemoryReader["pairedPaths"]>[number];
type Resolve = ReturnType<typeof projectResolver>;

const pairsRoot = (pair: Pair, resolve: Resolve): string | null =>
  resolve({ id: pair.projectId, name: pair.project });

function pairedSeeds(
  memory: MemoryReader,
  seeds: string[],
  root: string,
  resolve: Resolve,
): string[] {
  const paths = new Set<string>();
  for (const seed of seeds) {
    for (const pair of memory.pairedPaths([seed], PAIRED_PATHS)) {
      if (pairsRoot(pair, resolve) === root) paths.add(pair.path);
    }
  }
  return [...paths];
}

/** A store a search reads: `name` prefixes its lines (`""` for the current project). */
type Target = { name: string; root: string };

/** Which stores a search reads (`only`, or the current and its linked ones) and the `--file` path's owner. */
type Scope = {
  only: Target | null;
  file: { root: string; rel: string } | null;
};

/**
 * The scope `--project` and `--file` give; 1 once an unknown project name is printed, 0 when the file has
 * no owner (an empty result).
 */
function searchScope(
  current: string,
  named: string | undefined,
  file: string | undefined,
): Scope | number {
  const only = named === undefined ? null : namedStore(named, current);
  if (only === null && named !== undefined) return 1;
  if (file === undefined) return { only, file: null };
  // A sensitive path still searches: the store holds none, and its usage line records it as null.
  const owner = ownerOf(path.resolve(process.cwd(), file));
  if (owner.kind === "unowned" || !owner.rel) return 0;
  const rel = toPosix(owner.rel);
  return { only, file: { root: owner.root, rel } };
}

/**
 * The store `name` names, the current project as `""`; null once the unknown name is printed. Among
 * several stores of that name the newest wins, after a line naming them all.
 */
function namedStore(name: string, current: string): Target | null {
  if (name === projectName(current)) return { name: "", root: current };
  const roots = rootsOfName(name);
  const root = roots[0];
  if (root === undefined) {
    console.error(`crank-mem: no project ${name}.`);
    return null;
  }
  if (roots.length > 1) {
    console.error(
      `crank-mem: ${roots.length} projects are named ${name} (${roots.join(", ")}); reading ${root}, ` +
        'the newest. Give one a distinct "name" in its .crank/config.json.',
    );
  }
  return { name, root };
}

/** Each store the scope reads, with its graph list: its own code graph's, or a linked store's pairs and contract providers of the current seeds. */
function searchTargets(
  memory: MemoryReader,
  current: string,
  only: Target | null,
  text: string,
  resolve: Resolve,
): (Target & { related: SearchQuery["related"] })[] {
  const own = (t: Target) => ({
    ...t,
    related: readCodeDb(t.root, (db) => relatedFiles(db, text)),
  });
  if (only !== null) return [own(only)];
  const home = own({ name: "", root: current });
  const providers = home.related.seeds.flatMap((seed) => providersOf(current, seed));
  const linked = linkedProjects(memory)
    .filter((l) => l.root !== current)
    .map((l) => {
      const contract = providers.filter((p) => p.root === l.root).map((p) => p.path);
      const seeds = [...pairedSeeds(memory, home.related.seeds, l.root, resolve), ...contract];
      return { ...l, related: { seeds: [...new Set(seeds)], neighbours: [] } };
    });
  return [home, ...linked];
}

/** The owner's `pairedPaths` for the `--file` path, read from the current store or the owner's; [] when it will not open. */
async function ownerPairs(
  memory: MemoryReader,
  current: string,
  file: NonNullable<Scope["file"]>,
): Promise<Pair[]> {
  if (file.root === current) return memory.pairedPaths([file.rel], PAIRED_PATHS);
  const r = await readStoreWithin(file.root, (m) => m.pairedPaths([file.rel], PAIRED_PATHS));
  return r.status === "open" ? r.value : [];
}

/** A target's `--file` filter: the owner-relative path in the owner's store, else the paired paths in its project, as stored. */
function targetFiles(
  target: Target,
  file: Scope["file"],
  pairs: Pair[],
  resolve: Resolve,
): string[] | null {
  if (file === null) return null;
  if (target.root === file.root) return [file.rel];
  return pairs.filter((p) => pairsRoot(p, resolve) === target.root).map((p) => p.path);
}

/**
 * Each target store's hits (the current one's from `memory`, the others' that open), by fused score with
 * ties to the current project, one per content hash, cut to the query's limit. A target whose `--file`
 * filter holds no paths adds nothing. `current` is the root `memory` reads: the `--project` store when
 * `scope.only` names one.
 */
async function federatedSearch(
  memory: MemoryReader,
  current: string,
  scope: Scope,
  base: Omit<StoreQuery, "files" | "related">,
): Promise<StoreHit[]> {
  const pairs = scope.file === null ? [] : await ownerPairs(memory, current, scope.file);
  const resolve = projectResolver();
  const hits: StoreHit[] = [];
  for (const target of searchTargets(memory, current, scope.only, base.text, resolve)) {
    const files = targetFiles(target, scope.file, pairs, resolve);
    if (files?.length === 0) continue;
    const query = { ...base, files, related: target.related };
    if (target.root === current) {
      hits.push(...storeHits(memory, target.name, target.root, query));
      continue;
    }
    const r = await readStoreWithin(target.root, (m) =>
      storeHits(m, target.name, target.root, query),
    );
    if (r.status === "open") hits.push(...r.value);
  }
  if (scope.file === null) hits.push(...preferenceHits(base));
  // A stable sort keeps the current store's hits, listed first, ahead of equal scores.
  hits.sort((a, b) => b.score - a.score);
  const seen = new Set<string>();
  return hits.filter((hit) => !seen.has(hit.hash) && seen.add(hit.hash)).slice(0, base.limit);
}

/**
 * The preferences store's bullet hits, listed after every project store's so equal scores keep the
 * project first; none for a search that `--file`, `--stale` or a project bullet type narrows away.
 */
function preferenceHits(query: Omit<StoreQuery, "files" | "related">): StoreHit[] {
  const wanted =
    query.bullets &&
    !query.stale &&
    (query.bulletKind === null || query.bulletKind === "user_preference");
  if (!wanted) return [];
  const home = crankHome();
  const r = readPreferencesSync(
    (p) =>
      p.searchBullets({
        text: query.text,
        vector: query.vector,
        limit: query.limit,
        kind: query.bulletKind,
        sinceMs: query.sinceMs,
      }),
    home,
  );
  if (r.status !== "open") return [];
  return r.value.map(({ bullet, score }) => ({
    kind: "bullet",
    name: "",
    root: home,
    score,
    bullet,
    handle: `#u${bullet.id}`,
    hash: normalizedHash(bullet.text),
    createdAtMs: bullet.createdAtMs,
  }));
}

type SearchEvent = Omit<Extract<UsageEvent, { channel: "search" }>, "ids">;

/** One search usage line per store with that store's bare observation ids and, when it showed one, passage ids: the current project's always, each other's when it shows an observation or a passage. */
function recordSearch(
  current: string,
  hits: StoreHit[],
  lines: PassageLine[],
  event: SearchEvent,
): void {
  const shown = hits.filter((hit) => hit.kind === "observation");
  const roots = new Set([current, ...shown.map((hit) => hit.root), ...lines.map((l) => l.root)]);
  for (const root of roots) {
    const ids = shown.filter((hit) => hit.root === root).map((hit) => hit.line.id);
    const passages = lines.filter((line) => line.root === root).map((line) => line.id);
    recordUsage(root, cliActor(), { ...event, ids, ...(passages.length > 0 && { passages }) });
  }
}

/**
 * The query's embedding, or null when the store holds no `EMBED_MODEL` vectors or the local model
 * cannot run. It never fetches and never prints.
 */
export async function queryVector(
  memory: MemoryReader,
  text: string,
  host?: string,
): Promise<SearchQuery["vector"]> {
  if (!memory.hasVectors(EMBED_MODEL)) return null;
  try {
    const [values] = await embed([text], { remote: false, host });
    return { model: EMBED_MODEL, values: values! };
  } catch {
    return null;
  }
}

const PASSAGE_HEADING = "Session text (open one: crank-mem get <id>):";

/** The heading and one `<name>#t<id> <date> <preview>` line per passage; nothing when there is none. */
function printPassages(lines: PassageLine[]): void {
  if (lines.length === 0) return;
  console.log(PASSAGE_HEADING);
  for (const line of lines) {
    console.log(`${line.name}#t${line.id} ${localDate(Date.parse(line.endTs))} ${line.preview}`);
  }
}

/** How many passage lines a plain search shows. */
export const TEXT_LINES = 5;
export type PassageLine = PassageHit & { name: string; root: string };

/** The passages a search shows: the searched project's and its linked projects', best first, one per session. */
export function passageLines(
  memory: MemoryReader,
  current: string,
  only: Target | null,
  query: PassageQuery,
): PassageLine[] {
  const targets = only
    ? [only]
    : [{ name: "", root: current }, ...linkedProjects(memory).filter((l) => l.root !== current)];
  const lists = targets.map((target) => {
    const read = readText(target.root, (db) => searchPassages(db, query));
    return read.status === "open" ? read.value.map((hit) => ({ ...hit, ...target })) : [];
  });
  // Each project's lines keep their order; a rank in one project says nothing about a rank in another, so the
  // next line comes from the project whose next passage has the highest `strength`, the current project on a
  // tie. `strength` favours the project with more passages.
  const lines: PassageLine[] = [];
  const seen = new Set<string>();
  while (lines.length < query.limit) {
    const next = lists
      .filter((list) => list.length > 0)
      .reduce<PassageLine[] | null>(
        (best, list) => (best && best[0]!.strength >= list[0]!.strength ? best : list),
        null,
      );
    if (!next) break;
    const line = next.shift()!;
    if (!seen.has(line.sessionId) && seen.add(line.sessionId)) lines.push(line);
  }
  return lines;
}

type Handle = NonNullable<ReturnType<typeof parseHandle>>;

/** A store the handles name, the user's preferences store (rooted at the crank home) for the `u` handles: `handles` in the order given, each with its kind. */
type HandleStore = {
  name: string;
  root: string;
  preferences: boolean;
  handles: { id: number; kind: Handle["kind"] }[];
};

function parseHandles(args: string[]): Handle[] | null {
  const handles = args.map(parseHandle);
  return handles.every((h): h is Handle => h !== null) ? handles : null;
}

/**
 * The stores the handles name, in the order they first appear, then the current project when no handle names it;
 * a handle naming the current project counts as `#<id>`. Null once an unknown name is printed.
 */
function routeHandles(handles: Handle[], current: string): HandleStore[] | null {
  const stores = new Map<string, HandleStore>();
  const targets = new Map<string, Target | null>([["", { name: "", root: current }]]);
  for (const h of handles) {
    if (h.kind === "preference") {
      const home = crankHome();
      const store = stores.get(home) ?? { name: "", root: home, preferences: true, handles: [] };
      store.handles.push({ id: h.id, kind: h.kind });
      stores.set(home, store);
      continue;
    }
    let target = targets.get(h.project);
    if (target === undefined) targets.set(h.project, (target = namedStore(h.project, current)));
    if (target === null) return null;
    const store = stores.get(target.root) ?? { ...target, preferences: false, handles: [] };
    store.handles.push({ id: h.id, kind: h.kind });
    stores.set(target.root, store);
  }
  if (!stores.has(current))
    stores.set(current, { name: "", root: current, preferences: false, handles: [] });
  return [...stores.values()];
}

const DEFAULT_DEPTH = 5;
const NUMBER = /^\d+$/;

export async function timeline(args: string[]): Promise<number> {
  const { flags, rest } = parseArgs(args, COMMANDS.timeline.value);
  const handle = rest.length === 1 ? parseHandle(rest[0]!) : null;
  const depth = flags.depth ?? String(DEFAULT_DEPTH);
  if (handle === null || typeof depth !== "string" || !NUMBER.test(depth)) {
    console.error(COMMANDS.timeline.usage);
    return 1;
  }
  if (handle.kind !== "observation") {
    console.error("crank-mem: timeline takes an observation id.");
    return 1;
  }
  const project = openNearestProject();
  if (!project) return 1;
  const [store] = routeHandles([handle], project.root) ?? [];
  if (store === undefined) return 1;
  const [anchor, span] = [handle.id, Number(depth)];
  if (store.root !== project.root) {
    recordUsage(project.root, cliActor(), { channel: "timeline", anchor, depth: span, ids: [] });
  }
  return withMemory(store.root, false, (memory) => {
    const lines = memory.timeline(anchor, span);
    recordUsage(store.root, cliActor(), {
      channel: "timeline",
      anchor,
      depth: span,
      ids: lines === null ? null : lines.map((line) => line.id),
    });
    if (lines === null) {
      console.error(`crank-mem: no observation ${store.name}#${anchor}.`);
      return 1;
    }
    for (const line of lines) console.log(store.name + formatLine(line));
    return 0;
  });
}

const MAX_GET = 20;

const USER_PREFIX_CHARS = 8;

function authorLine(userId: string): string {
  return userId === localUserId() ? "by you" : `by user ${userId.slice(0, USER_PREFIX_CHARS)}`;
}

function symbolLines(root: string, o: Observation): string[] {
  const states = anchorStates(root, o.symbols);
  if (states.length === 0) return [];
  return [
    "symbols:",
    ...states.map(
      (s) => `  ${s.path} → ${s.qualified}${s.resolved === false ? " (unresolved)" : ""}`,
    ),
  ];
}

/** `root` is the project of the store `o` came from, whose code.db its symbol anchors check against. */
function formatObservation(o: Observation, root: string): string {
  const list = (paths: string[]) => (paths.length > 0 ? paths.join(", ") : "(none)");
  return [
    formatLine(o),
    `session: ${o.sessionId}`,
    ...(o.userId === null ? [] : [authorLine(o.userId)]),
    ...(o.staleFlag ? [`stale: ${localDate(o.staleFlag.atMs)} ${o.staleFlag.reason}`] : []),
    `narrative: ${o.narrative}`,
    o.facts.length > 0
      ? ["facts:", ...o.facts.map((fact) => `- ${fact}`)].join("\n")
      : "facts: (none)",
    `files read: ${list(o.filesRead)}`,
    `files modified: ${list(o.filesModified)}`,
    ...symbolLines(root, o),
  ].join("\n");
}

/** An archived bullet's `archived:` line and, when a replace archived it, the `replaced by:` line naming the new bullet. */
function archivedLines(archived: NonNullable<Bullet["archived"]>, prefix: string): string[] {
  return [
    `archived: ${localDate(archived.atMs)} ${archived.reason}`,
    ...(archived.replacedBy === null ? [] : [`replaced by: ${prefix}${archived.replacedBy}`]),
  ];
}

/** `prefix` is the handle up to the id (`storefront#b`, `#b` or `#u`), which names the bullet and its replacement alike. */
function formatBullet(b: Bullet, prefix: string): string {
  const sha = b.checkedSha === null ? "" : ` @${b.checkedSha}`;
  return [
    formatBulletLine(b, `${prefix}${b.id}`),
    `checked: ${b.checkedDate}${sha}`,
    ...(b.proposalId === null ? [] : [`from: proposal ${b.proposalId}`]),
    ...(b.archived === null ? [] : archivedLines(b.archived, prefix)),
  ].join("\n");
}

export async function get(args: string[]): Promise<number> {
  const handles = parseHandles(args);
  if (handles === null || handles.length === 0) {
    console.error(COMMANDS.get.usage);
    return 1;
  }
  const project = openNearestProject();
  if (!project) return 1;
  const requested = handles.slice(0, MAX_GET);
  const stores = routeHandles(requested, project.root);
  if (stores === null) return 1;
  const blocks: string[] = [];
  for (const store of stores) {
    const found = await getFrom(store, project.root);
    if (found === null) return 1;
    blocks.push(...found);
  }
  if (blocks.length === 0) {
    console.error(`crank-mem: no ${notFoundNoun(requested)} found.`);
    return 1;
  }
  console.log(blocks.join("\n\n"));
  return 0;
}

/** What a get that found nothing names: `passage` when every handle was one, `bullet` when none was an observation, else `observation`. */
function notFoundNoun(handles: Handle[]): string {
  if (handles.every((h) => h.kind === "passage")) return "passage";
  return handles.every((h) => h.kind !== "observation") ? "bullet" : "observation";
}

const TEXT_OFF_NOTE =
  "crank-mem: session text is off here; `crank-mem session-text on` shows it again.";

/** The passages `store`'s `t` handles name that its session text holds, by id; the current project's note prints when its text reads off. */
function readPassages(store: HandleStore, current: string, ids: number[]): Map<number, Passage> {
  if (ids.length === 0) return new Map();
  const r = readText(store.root, (db) => ids.map((id) => passageById(db, id)));
  if (r.status === "off" && store.root === current) console.error(TEXT_OFF_NOTE);
  const found = r.status === "open" ? r.value.filter((p): p is Passage => p !== null) : [];
  return new Map(found.map((p) => [p.id, p]));
}

/** `<name>#t<id> <date> passage <n> of <total> (before …, after …)`, then the text without the blank lines that ended its passage; the parenthesis names only the neighbours there are. */
function formatPassage(p: Passage, prefix: string): string {
  const neighbours = [
    p.before === null ? null : `before ${prefix}${p.before}`,
    p.after === null ? null : `after ${prefix}${p.after}`,
  ].filter((n) => n !== null);
  const near = neighbours.length > 0 ? ` (${neighbours.join(", ")})` : "";
  const header = `${prefix}${p.id} ${localDate(Date.parse(p.endTs))} passage ${p.position} of ${p.of}${near}`;
  return `${header}\n${p.text.trimEnd()}`;
}

/**
 * `store`'s blocks for its handles in the order given, after its usage line, which records observation ids
 * and, when it found one, passage ids; null once the current store's note is printed.
 */
async function getFrom(store: HandleStore, current: string): Promise<string[] | null> {
  if (store.preferences) return getPreferences(store);
  const idsOf = (kind: Handle["kind"]) =>
    store.handles.filter((h) => h.kind === kind).map((h) => h.id);
  const [observationIds, bulletIds] = [idsOf("observation"), idsOf("bullet")];
  const r =
    observationIds.length + bulletIds.length === 0
      ? { status: "open" as const, value: { observations: [], bullets: [] } }
      : await readStore(store.root, (memory) => ({
          observations: memory.get(observationIds),
          bullets: bulletIds.length > 0 ? memory.bulletsById(bulletIds) : [],
        }));
  if (r.status !== "open") {
    if (store.root !== current) return [];
    console.error(STORE_TEXT[r.status].note);
    return null;
  }
  const { observations, bullets } = r.value;
  const passages = readPassages(store, current, idsOf("passage"));
  recordUsage(store.root, cliActor(), {
    channel: "get",
    requested: observationIds,
    found: observations.map((o) => o.id),
    ...(passages.size > 0 && { passages: [...passages.keys()] }),
  });
  const observationById = new Map(observations.map((o) => [o.id, o]));
  const bulletById = new Map(bullets.map((b) => [b.id, b]));
  return store.handles.flatMap((h) => {
    const o = h.kind === "observation" ? observationById.get(h.id) : undefined;
    const b = h.kind === "bullet" ? bulletById.get(h.id) : undefined;
    const p = h.kind === "passage" ? passages.get(h.id) : undefined;
    if (o) return [store.name + formatObservation(o, store.root)];
    if (p) return [formatPassage(p, `${store.name}#t`)];
    return b ? [formatBullet(b, `${store.name}#b`)] : [];
  });
}

/** The preferences store's blocks for its `u` handles in the order given; none when it does not open. It records no usage line. */
function getPreferences(store: HandleStore): string[] {
  const r = readPreferencesSync((p) => p.bulletsById(store.handles.map((h) => h.id)), store.root);
  if (r.status !== "open") return [];
  const byId = new Map(r.value.map((b) => [b.id, b]));
  return store.handles.flatMap((h) => {
    const b = byId.get(h.id);
    return b ? [formatBullet(b, "#u")] : [];
  });
}
