// The recall search functions the search command, the dashboard and the eval scripts share.
import { EMBED_MODEL, embed } from "../daemon/embedder.ts";
import { searchPassages, type PassageHit, type PassageQuery } from "../daemon/passages.ts";
import { readText } from "../daemon/text-store.ts";
import { linkedProjects } from "../hooks/lib/linked.ts";
import type { MemoryReader, SearchQuery } from "../hooks/lib/memory.ts";

/** A store a search reads: `name` prefixes its lines (`""` for the current project). */
export type Target = { name: string; root: string };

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
