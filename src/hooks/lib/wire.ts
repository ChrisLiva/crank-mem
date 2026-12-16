// The shapes, constants and guards the dashboard server answers in and the
// dashboard page reads, and the status rule (`projectStatus`) whose result they carry.
// This file imports nothing, so the dashboard's tsconfig, which cannot
// resolve `node:` imports, compiles it too.

/** SCHEMA_V1's observations.type CHECK repeats this list as a literal; schema v1 freezes it. */
export const OBSERVATION_TYPES = [
  "bugfix",
  "feature",
  "refactor",
  "change",
  "discovery",
  "decision",
] as const;
export type ObservationType = (typeof OBSERVATION_TYPES)[number];
export const isObservationType = (value: string): value is ObservationType =>
  OBSERVATION_TYPES.some((t) => t === value);
export const PROPOSAL_KINDS = ["user_preference", "project_convention", "memory"] as const;
export type ProposalKind = (typeof PROPOSAL_KINDS)[number];
export const PROPOSAL_STATES = ["pending", "accepted", "rejected", "expired"] as const;
export type ProposalState = (typeof PROPOSAL_STATES)[number];
export const isProposalState = (value: string): value is ProposalState =>
  PROPOSAL_STATES.some((s) => s === value);
export type ProposalRow = {
  id: number;
  kind: ProposalKind;
  bullet: string;
  state: ProposalState;
  reason: string | null;
  createdAtMs: number;
  decidedAtMs: number | null;
};
export type StaleRow = {
  id: number;
  title: string;
  staleAtMs: number;
  reason: string;
  reviewed: boolean;
};
export type ObservationLine = {
  id: number;
  createdAtMs: number;
  type: ObservationType;
  title: string;
  stale: boolean;
  /** The commit its digest was anchored to; null when the digest recorded none. */
  head: string | null;
};
export type Observation = ObservationLine & {
  sessionId: string;
  /** The id of the user whose session wrote the observation, null when the store never recorded one. */
  userId: string | null;
  narrative: string;
  facts: string[];
  filesRead: string[];
  filesModified: string[];
  /** The symbols the digest named, as stored: the file's path when the digest ran and the symbol's qualified name. */
  symbols: { path: string; qualified: string }[];
  staleFlag: { atMs: number; reason: string } | null;
};
export type ConsolidationOutcome = "ok" | "conflict" | "rejected" | "retry" | "stopped";
export type ConsolidationRow = {
  id: number;
  startedAtMs: number;
  finishedAtMs: number;
  outcome: ConsolidationOutcome;
  model: string | null;
  costUsd: number;
};

/** Whether memory.db opened and answers queries, or why not. */
export type StoreStatus = "open" | "missing" | "older" | "newer" | "unreadable";

export type Tone = "ok" | "warn" | "bad" | "off";

/** A thrown value's message: an Error's `message`, anything else as a string. */
export const errorMessage = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

/** Dollars to the cent, or to two significant digits under a cent. */
export function formatUsd(usd: number): string {
  return usd > 0 && usd < 0.01 ? `$${usd.toPrecision(2)}` : `$${usd.toFixed(2)}`;
}

/** What a project's capture needs; `fix` is null when nothing does. */
export type Status = { tone: Tone; label: string; fix: { text: string; command?: string } | null };

/** Whether a project's `code.db` serves: `rebuild` is a corrupt file or another schema version. */
export type GraphStatus = "open" | "missing" | "rebuild" | "unreadable";

/**
 * One project's capture health; its spool counts only this project's entries. `memory` is
 * null unless the store opened; `monthCostUsd` is digests plus consolidations since the
 * local month began. `status` is `projectStatus` over the other fields.
 */
export type HealthSummary = {
  digest: "on" | "off" | "stopped";
  stopReason: string | null;
  daemonAlive: boolean;
  spool: { waiting: number; parked: number };
  store: StoreStatus;
  /** The code graph: its status, the files it holds and the parseable files still awaiting a parse. */
  graph: { status: GraphStatus; files: number; pending: number };
  /** The store's distinct forward project refs, and how many of them name an installed project. */
  linkedProjects: { resolved: number; total: number };
  memory: {
    observations: number;
    unembedded: number;
    lastDigestMs: number | null;
    monthCostUsd: number;
    pendingProposals: number;
    staleFlags: number;
    lastConsolidation: { startedMs: number; outcome: ConsolidationOutcome } | null;
  } | null;
  lastSnapshotMs: number | null;
  embedderReady: boolean;
  status: Status;
};

/**
 * The release check as `/api/updates` answers it: the running version, the last check's
 * latest release (with its notes link) and result, the update settings, and the registered
 * projects whose vendored hooks lag the running version. `available` is false in a clone.
 */
export type UpdateStatus = {
  installed: string;
  installedCopy: boolean;
  latest: { version: string; releasedAt: string; notesUrl: string } | null;
  available: boolean;
  checkedAtMs: number | null;
  error: string | null;
  auto: boolean;
  checkDaily: boolean;
  behind: Array<{ root: string; name: string; vendored: string }>;
};

/** What each store status that is not "open" reads as: `note` on the CLI, hooks and dashboard routes, `state` in the `stats` memory row, `fix` in `projectStatus`. */
export const STORE_TEXT = {
  missing: {
    note: "crank-mem: no memory exists yet.",
    state: "none yet",
    fix: { text: "The first digest creates it." },
  },
  older: {
    note: "crank-mem: memory.db predates this version; run `crank-mem upgrade`.",
    state: "older than this version; run crank-mem upgrade",
    fix: { text: "memory.db predates this version.", command: "crank-mem upgrade" },
  },
  newer: {
    note: "crank-mem: memory.db is newer than this version; run `crank-mem upgrade`.",
    state: "newer than this version; run crank-mem upgrade",
    fix: { text: "memory.db is newer than this version.", command: "crank-mem upgrade" },
  },
  unreadable: {
    note: "crank-mem: .crank/memory.db is not a readable database.",
    state: "unreadable",
    fix: { text: "memory.db is not a readable database.", command: "crank-mem restore-memory" },
  },
} as const;

/** The status a code graph that cannot serve gives the project; null when it serves or is absent. */
function graphProblem(status: GraphStatus): Status | null {
  if (status !== "rebuild" && status !== "unreadable") return null;
  return {
    tone: "bad",
    label: "Code graph needs a look",
    fix: {
      text:
        status === "rebuild"
          ? "code.db is corrupt or from another version."
          : "code.db is not a readable database.",
      command: "crank-mem scan",
    },
  };
}

/**
 * The first problem in order of how much it stops: a code graph that needs a rebuild or
 * cannot be read (hooks and commands use it with digests off), digests off or stopped,
 * a store that does not open, a daemon that is down while entries wait, parked
 * entries, an embedder that is not ready.
 */
export function projectStatus(h: Omit<HealthSummary, "status">): Status {
  const graph = graphProblem(h.graph.status);
  if (graph) return graph;
  if (h.digest === "off")
    return {
      tone: "off",
      label: "Digests off",
      fix: { text: "Digests are off in this checkout.", command: "crank-mem digest on" },
    };
  if (h.digest === "stopped")
    return {
      tone: "bad",
      label: "Stopped",
      fix: {
        text:
          h.stopReason === "credential"
            ? "Digests stopped on a credential other than your Claude login."
            : "Digests stopped: claude is not logged in. Log in, then resume.",
        command: "crank-mem digest resume",
      },
    };
  if (h.store !== "open")
    return {
      tone: h.store === "missing" ? "off" : "bad",
      label: h.store === "missing" ? "No memory yet" : "Store needs a look",
      fix: STORE_TEXT[h.store].fix,
    };
  if (!h.daemonAlive && h.spool.waiting > 0)
    return {
      tone: "warn",
      label: "Daemon down",
      fix: {
        text: `${h.spool.waiting} waiting with no daemon to digest them.`,
        command: "crank-mem digest resume",
      },
    };
  if (h.spool.parked > 0)
    return {
      tone: "warn",
      label: "Parked entries",
      fix: {
        text: `${h.spool.parked} parked: no digest job could finish them. Each returns when its session writes again.`,
      },
    };
  if (!h.embedderReady)
    return {
      tone: "warn",
      label: "Keyword search only",
      fix: { text: "The local search model is not installed.", command: "crank-mem setup" },
    };
  return { tone: "ok", label: "Healthy", fix: null };
}

/** One local day of a store's upkeep; `costUsd` is list price. */
export type ActivityDay = {
  date: string;
  digests: number;
  observations: number;
  costUsd: number;
  consolidations: number;
  accepted: number;
  rejected: number;
  staleFlags: number;
};

export const ACTIVITY_DAYS = [7, 30, 90] as const;
export type ActivityWindow = (typeof ACTIVITY_DAYS)[number];

export const USAGE_CHANNELS = [
  "session-start",
  "subagent-start",
  "file-history",
  "edit-push",
  "brief-push",
  "search",
  "timeline",
  "get",
  "outline",
  "unfold",
  "callers",
  "callees",
  "impact",
  "anatomy",
] as const;
export type UsageChannel = (typeof USAGE_CHANNELS)[number];

export type UsageMetrics = {
  perDay: { date: string; counts: Record<UsageChannel, number> }[];
  searches: number;
  zeroResultShare: number | null;
  keywordShare: number | null;
  followThrough: number | null;
  recallReach: number | null;
  surfacedFollowThrough: number | null;
  /** Symbols an edit push showed or withheld, and how many of them the session then read or edited a file of. */
  editFollowThrough: {
    shown: { symbols: number; followed: number };
    silent: { symbols: number; followed: number };
  };
  /** Subagent briefs shown, and how many of them the session then followed: it read or edited a lead file or opened a brief's id. */
  briefFollowThrough: { briefs: number; followed: number };
  topQueries: {
    query: string;
    count: number;
    lastMs: number;
    meanResults: number;
    /** `passages` holds the session-text passage ids the run showed. */
    runs: { ts: number; ids: number[]; passages: number[] }[];
  }[];
  surfaced: { id: number; count: number; title: string }[];
  neverSurfacedShare: number | null;
  filesWithoutMemory: { path: string; count: number }[];
};

/** A git repo read or written outside any crank-mem install (`<crank home>/untouched.json`). */
export type UntouchedRepo = { root: string; lastSeenMs: number; sessions: string[] };
