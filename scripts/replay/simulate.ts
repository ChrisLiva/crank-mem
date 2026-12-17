// Fires each push at the moments its hook would have fired in past sessions, through the
// functions in src/hooks/lib/push-select.ts, and records what the agent did next.

import * as fs from "node:fs";
import * as path from "node:path";
import type * as sqlite from "node:sqlite";
import type { Bullet } from "../../src/hooks/lib/bullet-store.ts";
import { isIndexedFile, symbolsInFile, type SymbolRow } from "../../src/hooks/lib/code-graph.ts";
import { ownedPath } from "../../src/hooks/lib/hook-io.ts";
import { excerptLists, excerptOf, SUBAGENT_EXCERPT_BYTES } from "../../src/hooks/lib/injection.ts";
import type { MemoryReader } from "../../src/hooks/lib/memory.ts";
import { ownerOf } from "../../src/hooks/lib/owner.ts";
import { relatedFiles } from "../../src/hooks/lib/related-files.ts";
import {
  briefPush,
  bulletPush,
  cochangePush,
  failurePush,
  grepSymbol,
  isFailedCheck,
  outputPaths,
  promptPush,
  symbolPush,
  type Picked,
  type PushKind,
  type SymbolRef,
} from "../../src/hooks/lib/push-select.ts";
import {
  shellGrepNames,
  shellHistoryPaths,
  shellReadPaths,
} from "../../src/hooks/lib/shell-reads.ts";
import type { Agent, Call, Ev } from "./sessions.ts";
import { CochangeHistory } from "./cochange.ts";

/** The lines post-read shows on a file's first read in an agent (`post-read.ts` → HISTORY_LINES). */
const HISTORY_LINES = 5;
/** About the lines session start's recent-memory section fits in its 1,536 bytes. */
const START_RECENT_LINES = 10;
/** About the bytes session start's cerebrum section gets: 4,550 in this repo on 2026-12-17. */
const START_EXCERPT_BYTES = 4500;
const EDIT_TOOLS = new Set(["Edit", "Write", "NotebookEdit"]);
/** The tool a subagent ends with (`subagent-brief.ts` → HANDBACK_TOOL). */
const HANDBACK_TOOL = "SubagentHandback";
const SYMBOL_KINDS = new Set(["fn", "method", "class"]);
/** The near baseline reads the rows on at most this many of the latest touched files, and this many rows. */
const NEAR_FILES = 20;
const NEAR_ROWS = 200;
const OPENS = /\bcrank-mem\s+(?:get|timeline)\s+([^|;&\n]*)/g;

/** One firing: what it pushed, what the agent had touched before, and the events after it. */
export type Trial = {
  kind: PushKind;
  session: string;
  agent: string;
  ts: number;
  picked: Picked;
  /** Files the trigger itself names, which the agent was going to open anyway. */
  triggerFiles: Set<string>;
  touchedBefore: Set<string>;
  window: Ev[];
  /** The files the agent read and edited in the window. */
  after: Touch;
  ms: number;
  /** What a push that knew only where the agent is would pick from: the rows on its files, or a file's graph neighbours. */
  near: (number | string)[];
  /** A short account of the trigger, for the judge. */
  context: string;
};

/** A trigger that matched, whether or not its push found anything to show. */
export type Counts = Record<PushKind, number>;

export type Touch = { reads: string[]; edits: string[] };

export class Replay {
  readonly trials: Trial[] = [];
  readonly triggers: Counts = {
    failure: 0,
    "edit-memory": 0,
    brief: 0,
    cochange: 0,
    prompt: 0,
    "grep-memory": 0,
    bullet: 0,
  };
  calls = 0;
  unplacedEdits = 0;
  private rels = new Map<string, string | null>();

  private readonly root: string;
  private readonly m: MemoryReader;
  private readonly db: sqlite.DatabaseSync;
  private readonly windowSize: number;
  private readonly cochange: CochangeHistory;
  private readonly bullets: Bullet[];

  constructor(root: string, m: MemoryReader, db: sqlite.DatabaseSync, windowSize: number) {
    this.root = root;
    this.m = m;
    this.db = db;
    this.windowSize = windowSize;
    this.cochange = new CochangeHistory(root, (rel) => isIndexedFile(db, rel));
    this.bullets = m.allBullets();
  }

  /** The bullets stored before `ts` and not archived by then. */
  private bulletsAt(ts: number): Bullet[] {
    return this.bullets.filter(
      (b) => b.createdAtMs < ts && (b.archived === null || b.archived.atMs > ts),
    );
  }

  /** The project-relative path `p` names from `cwd`, or null when it is outside the project. */
  rel(cwd: string, p: string): string | null {
    const abs = path.resolve(cwd, p);
    let rel = this.rels.get(abs);
    if (rel === undefined) {
      const owned = ownedPath(ownerOf(abs));
      rel = owned !== null && owned.root === this.root ? owned.rel : null;
      this.rels.set(abs, rel);
    }
    return rel;
  }

  touchOf(cwd: string, call: Call): Touch {
    const { file_path, command } = call.input;
    const rels = (paths: string[]) => paths.flatMap((p) => this.rel(cwd, p) ?? []);
    if (call.name === "Read" && typeof file_path === "string")
      return { reads: rels([file_path]), edits: [] };
    if (EDIT_TOOLS.has(call.name) && typeof file_path === "string")
      return { reads: [], edits: rels([file_path]) };
    if (call.name === "Bash" && typeof command === "string")
      return {
        reads: rels([...shellReadPaths(command), ...shellHistoryPaths(command)]),
        edits: [],
      };
    return { reads: [], edits: [] };
  }

  /** Replays one agent's events, firing each push the events trigger. */
  run(agent: Agent): void {
    const cwd = agent.cwd ?? this.root;
    const st = new AgentState();
    if (agent.agent === "main") {
      for (const l of this.m.list({
        limit: START_RECENT_LINES,
        type: null,
        files: null,
        stale: false,
        before: { createdAtMs: agent.startTs, id: 0 },
      }))
        st.shown.add(l.id);
    }
    const lists = excerptLists(this.bulletsAt(agent.startTs), []);
    if (lists !== null) {
      const main = agent.agent === "main";
      const budget = main ? START_EXCERPT_BYTES : SUBAGENT_EXCERPT_BYTES;
      for (const id of excerptOf(lists, budget, undefined, !main).shownIds) st.bullets.add(id);
    }
    // The brief arrives with the result of a subagent's first call that returns (ADR 0029).
    let briefDue = agent.agent !== "main" && agent.prompt !== null;
    agent.events.forEach((ev, i) => {
      if (ev.kind === "prompt") {
        this.fire(agent, i, "prompt", ev.ts, new Set(), st, `user message: ${ev.text}`, () =>
          promptPush(this.m, this.db, ev.text, st.order, st.shown, ev.ts),
        );
        return;
      }
      this.calls++;
      const touch = this.touchOf(cwd, ev);
      this.preTriggers(agent, i, ev, touch, st);
      this.postTriggers(agent, i, cwd, ev, st);
      if (briefDue && !ev.failed && ev.name !== HANDBACK_TOOL) {
        briefDue = false;
        this.fire(agent, i, "brief", ev.ts, new Set(), st, `subagent prompt: ${agent.prompt}`, () =>
          briefPush(this.m, this.db, agent.prompt!, ev.ts),
        );
      }
      st.touch(touch, (rel) => {
        this.historyShown(rel, ev.ts, st);
        this.fire(agent, i, "bullet", ev.ts, new Set([rel]), st, `read of ${rel}`, () => {
          const picked = bulletPush(this.bulletsAt(ev.ts), rel, st.bullets);
          for (const id of picked?.bullets ?? []) st.bullets.add(id);
          return picked;
        });
      });
    });
  }

  /** Pushes that fire before a call runs: the edit's symbol memory and its co-change partners. */
  private preTriggers(agent: Agent, i: number, call: Call, touch: Touch, st: AgentState): void {
    for (const rel of touch.edits) {
      if (!isIndexedFile(this.db, rel)) continue;
      const context = `edit of ${rel}: ${String(call.input.old_string ?? call.input.content ?? "")}`;
      const symbols = this.placeEdit(rel, call).filter(
        (s) => !st.edited.has(`${s.path}#${s.qualified}`),
      );
      if (symbols.length > 0) {
        for (const s of symbols) st.edited.add(`${s.path}#${s.qualified}`);
        this.fire(agent, i, "edit-memory", call.ts, new Set([rel]), st, context, () =>
          symbolPush(this.m, symbols, st.shown, call.ts),
        );
      }
      if (st.cochange.has(rel)) continue;
      st.cochange.add(rel);
      this.fire(agent, i, "cochange", call.ts, new Set([rel]), st, context, () =>
        cochangePush(this.cochange.partnersAt(rel, call.ts), rel, new Set([...st.touched, rel])),
      );
    }
  }

  /** Pushes that fire after a Bash call returns: a failed check's files and a grep's symbol. */
  private postTriggers(agent: Agent, i: number, cwd: string, call: Call, st: AgentState): void {
    const command = call.input.command;
    if (call.name !== "Bash" || typeof command !== "string") return;
    const nonZero = call.failed && call.output.startsWith("Exit code");
    if (isFailedCheck(command, call.output, nonZero)) {
      const files = [
        ...new Set(outputPaths(call.output).flatMap((p) => this.rel(cwd, p) ?? [])),
      ].filter((rel) => isIndexedFile(this.db, rel));
      this.fire(
        agent,
        i,
        "failure",
        call.ts,
        new Set(files),
        st,
        `failed check: ${command}\n${call.output}`,
        () => failurePush(this.m, files, st.shown, call.ts),
      );
    }
    for (const name of shellGrepNames(command).flat()) {
      const symbol = grepSymbol(this.db, name);
      if (symbol === null || st.grepped.has(`${symbol.path}#${symbol.qualified}`)) continue;
      st.grepped.add(`${symbol.path}#${symbol.qualified}`);
      this.fire(
        agent,
        i,
        "grep-memory",
        call.ts,
        new Set([symbol.path]),
        st,
        `grep: ${command}`,
        () => symbolPush(this.m, [symbol], st.shown, call.ts),
      );
    }
  }

  private fire(
    agent: Agent,
    i: number,
    kind: PushKind,
    ts: number,
    triggerFiles: Set<string>,
    st: AgentState,
    context: string,
    pick: () => Picked | null,
  ): void {
    this.triggers[kind]++;
    const cwd = agent.cwd ?? this.root;
    const started = performance.now();
    const picked = pick();
    const ms = performance.now() - started;
    if (picked === null) return;
    // A brief's trigger files are the seeds its prompt names, known only once it has picked.
    if (kind === "brief") for (const f of picked.files) triggerFiles.add(f);
    for (const id of picked.ids) st.shown.add(id);
    const window = windowAfter(
      agent.events,
      i,
      kind === "brief" ? this.windowSize * 2 : this.windowSize,
    );
    const after: Touch = { reads: [], edits: [] };
    for (const ev of window) {
      if (ev.kind !== "call") continue;
      const t = this.touchOf(cwd, ev);
      after.reads.push(...t.reads);
      after.edits.push(...t.edits);
    }
    this.trials.push({
      kind,
      session: agent.session,
      agent: agent.agent,
      ts,
      picked,
      triggerFiles,
      touchedBefore: new Set(st.touched),
      window,
      after,
      ms,
      near: this.nearPool(kind, triggerFiles, st, ts),
      context,
    });
  }

  /** The near baseline's pool: for co-change the edited file's import and call neighbours, else the rows on the files touched so far and the trigger's own. */
  private nearPool(
    kind: PushKind,
    triggerFiles: Set<string>,
    st: AgentState,
    ts: number,
  ): (number | string)[] {
    if (kind === "cochange" || kind === "bullet") {
      const [rel] = triggerFiles;
      return relatedFiles(this.db, rel!)
        .neighbours.map((n) => n.path)
        .filter((p) => !st.touched.has(p));
    }
    const files = [...new Set([...st.order.slice(-NEAR_FILES), ...triggerFiles])];
    if (files.length === 0) return [];
    return this.m
      .list({
        limit: NEAR_ROWS,
        type: null,
        files,
        stale: false,
        before: { createdAtMs: ts, id: 0 },
      })
      .map((l) => l.id);
  }

  /** What post-read would show on a file's first read: its newest lines then. */
  private historyShown(rel: string, ts: number, st: AgentState): void {
    for (const l of this.m.list({
      limit: HISTORY_LINES,
      type: null,
      files: [rel],
      stale: false,
      before: { createdAtMs: ts, id: 0 },
    }))
      st.shown.add(l.id);
  }

  /** The symbols an Edit's old text covers in the file as it stands now; none when the text is gone from it. */
  private placeEdit(rel: string, call: Call): SymbolRef[] {
    const old = call.input.old_string;
    if (typeof old !== "string" || old.trim() === "") {
      this.unplacedEdits++;
      return [];
    }
    let text: string;
    try {
      text = fs.readFileSync(path.join(this.root, rel), "utf8");
    } catch {
      this.unplacedEdits++;
      return [];
    }
    const span = placeText(text, old);
    if (span === null) {
      this.unplacedEdits++;
      return [];
    }
    const [first, last] = span;
    const rows = symbolsInFile(this.db, rel).filter((r) => SYMBOL_KINDS.has(r.kind));
    return deepestCovering(rows, first, last).map((r) => ({
      path: rel,
      qualified: r.qualified,
      name: r.name,
    }));
  }
}

/** A line of edited text long enough to stand for its place in a file. */
const MIN_ANCHOR_LINE = 12;

/**
 * The first and last line `old` covers in `text`: where it stands whole, else where the first of its
 * lines that occurs exactly once in `text` stands, since the file has changed since the edit.
 */
function placeText(text: string, old: string): [number, number] | null {
  const lineAt = (offset: number) => text.slice(0, offset).split("\n").length;
  const whole = text.indexOf(old);
  if (whole !== -1) return [lineAt(whole), lineAt(whole + old.replace(/\n$/, "").length)];
  for (const line of old.split("\n")) {
    const anchor = line.trim();
    if (anchor.length < MIN_ANCHOR_LINE) continue;
    const at = text.indexOf(anchor);
    if (at !== -1 && text.indexOf(anchor, at + 1) === -1) return [lineAt(at), lineAt(at)];
  }
  return null;
}

/** The deepest symbol on each line from `first` to `last`, each once. */
function deepestCovering(rows: SymbolRow[], first: number, last: number): SymbolRow[] {
  const hit = new Map<number, SymbolRow>();
  for (let line = first; line <= last; line++) {
    const row = rows.findLast((r) => r.start <= line && line <= r.end);
    if (row) hit.set(row.id, row);
  }
  return [...hit.values()];
}

/** The `size` events after index `i`, ending before the next typed prompt. */
function windowAfter(events: Ev[], i: number, size: number): Ev[] {
  const out: Ev[] = [];
  for (const ev of events.slice(i + 1)) {
    if (ev.kind === "prompt" || out.length === size) break;
    out.push(ev);
  }
  return out;
}

/** The ids a window's `crank-mem get` and `timeline` commands open, this project's only. */
export function openedIds(window: Ev[]): Set<number> {
  const ids = new Set<number>();
  for (const ev of window) {
    if (ev.kind !== "call" || typeof ev.input.command !== "string") continue;
    for (const m of ev.input.command.matchAll(OPENS))
      for (const word of m[1]!.split(/\s+/)) {
        const id = /^#?(\d+)$/.exec(word);
        if (id) ids.add(Number(id[1]));
      }
  }
  return ids;
}

class AgentState {
  readonly touched = new Set<string>();
  /** Touched files in first-touch order, the working set a prompt push starts from. */
  readonly order: string[] = [];
  readonly shown = new Set<number>();
  /** Ids of the bullets this agent was shown, at its start or by a push. */
  readonly bullets = new Set<number>();
  /** `path#qualified` of the symbols an edit or a grep already pushed for, each push on its own. */
  readonly edited = new Set<string>();
  readonly grepped = new Set<string>();
  readonly cochange = new Set<string>();
  private readonly histories = new Set<string>();

  touch(t: Touch, showHistory: (rel: string) => void): void {
    for (const rel of t.reads)
      if (!this.histories.has(rel)) {
        this.histories.add(rel);
        showHistory(rel);
      }
    for (const rel of [...t.reads, ...t.edits])
      if (!this.touched.has(rel)) {
        this.touched.add(rel);
        this.order.push(rel);
      }
  }
}
