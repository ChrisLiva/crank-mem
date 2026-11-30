import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { CRANK_DIR, loadConfig } from "../hooks/lib/config.ts";
import { isProjectFile } from "../hooks/lib/hook-io.ts";
import { memoryPath, type MemoryReader, readStore, storeStatus } from "../hooks/lib/memory.ts";
import { readCodeDb } from "../hooks/lib/code-db.ts";
import { expandPaths } from "../hooks/lib/code-graph.ts";
import { byCodeUnit } from "../hooks/lib/indexable.ts";
import { relatedFiles } from "../hooks/lib/related-files.ts";
import { readUsage } from "../hooks/lib/usage.ts";
import {
  ACTIVITY_DAYS,
  isObservationType,
  isProposalState,
  type ConsolidationRow,
  type ObservationLine,
  type ProposalRow,
  type StaleRow,
  STORE_TEXT,
  type UpdateStatus,
} from "../hooks/lib/wire.ts";
import { EMBED_MODEL } from "../daemon/embedder.ts";
import { queryVector } from "./recall.ts";
import { projectName } from "../hooks/lib/owner.ts";
import { installedStores } from "../hooks/lib/registry.ts";
import { readUntouched } from "../hooks/lib/untouched.ts";
import { captureSummary } from "./stats.ts";
import {
  checkDue,
  checkNow,
  laggingProjects,
  readUpdateState,
  updateAvailable,
} from "./updates.ts";
import { activityDays, usageMetrics, windowStart } from "./usage-metrics.ts";
import { currentVersion, installedCopy, releaseBase } from "./version.ts";

// The dashboard's HTTP server: loopback only, and every request carries the
// session cookie, which the URL's `?token=` trades for once. The checks run
// in order (Host, method, token or cookie, then path) and the first failure answers.

const COOKIE = "crank_dashboard";
const UNAUTHORIZED_BODY = "crank-mem dashboard: open the URL that `crank-mem dashboard` printed.\n";
const FORBIDDEN_HOST_BODY = "crank-mem dashboard: forbidden host.\n";
const INTERNAL_ERROR_BODY = "crank-mem dashboard: internal error.\n";
const BAD_REQUEST_BODY = "crank-mem dashboard: bad request.\n";
const SECURITY_HEADERS = {
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'",
};

/** Constant-time equality; a length mismatch fails without comparing. */
function sameToken(given: string, token: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function cookieValue(header: string | undefined, name: string): string | null {
  for (const pair of (header ?? "").split(";")) {
    const eq = pair.indexOf("=");
    if (eq !== -1 && pair.slice(0, eq).trim() === name) return pair.slice(eq + 1).trim();
  }
  return null;
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

/** The file under `distDir` that `pathname` names, or null for a miss, a directory or an escape. */
function staticFile(distDir: string, pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname === "/" ? "/index.html" : pathname);
  } catch {
    return null;
  }
  const root = path.resolve(distDir);
  const file = path.resolve(root, "." + decoded);
  if (!file.startsWith(root + path.sep)) return null;
  try {
    return fs.statSync(file).isFile() ? file : null;
  } catch {
    return null;
  }
}

type Project = { id: string; name: string; root: string };

/**
 * The registered roots that still hold `.crank/config.json`, one per store and
 * listed under the root that holds the store, ordered by name and then root.
 */
function listProjects(): Project[] {
  const projects = installedStores().map(({ root, storeDir }) => ({
    id: crypto.createHash("sha256").update(storeDir).digest("hex").slice(0, 12),
    name: projectName(root),
    root,
  }));
  return projects.sort((a, b) => byCodeUnit(a.name, b.name) || byCodeUnit(a.root, b.root));
}

function projectById(id: string): Project | null {
  return listProjects().find((p) => p.id === id) ?? null;
}

function projectsBody(): string {
  const projects = listProjects().map((p) => ({ ...p, memory: storeStatus(p.root) }));
  return JSON.stringify({ projects });
}

/** A `<ms>:<id>` paging cursor, or null for anything else. */
function parseCursor(s: string): { ms: number; id: number } | null {
  const m = /^(\d+):(\d+)$/.exec(s);
  return m ? { ms: Number(m[1]), id: Number(m[2]) } : null;
}

/** The first `limit` of the `limit + 1` rows a reader returned, and the last kept row's cursor when the extra row exists. */
function pageOf<T>(
  rows: T[],
  limit: number,
  cursor: (row: T) => string,
): { rows: T[]; next: string | null } {
  const kept = rows.slice(0, limit);
  return { rows: kept, next: rows.length > limit ? cursor(kept[kept.length - 1]!) : null };
}

function parseId(s: string): number | null {
  return /^\d+$/.test(s) ? Number(s) : null;
}

const PAGE = 50;
type Answer = { status: number; body?: unknown };

/** `fn`'s answer over the project's store, or the store's note as the body when it does not open. */
async function storeBody<T>(
  root: string,
  fn: (memory: MemoryReader) => T | Promise<T>,
): Promise<T | { note: string }> {
  const read = await readStore(root, fn);
  return read.status === "open" ? read.value : { note: STORE_TEXT[read.status].note };
}

/** `GET …/observations`: one page of lines, newest first. */
async function observations(root: string, params: URLSearchParams): Promise<Answer> {
  const beforeParam = params.get("before");
  const before = beforeParam === null ? null : parseCursor(beforeParam);
  const type = params.get("type");
  const q = params.get("q");
  if (beforeParam !== null && before === null) return { status: 400 };
  if (type !== null && !isObservationType(type)) return { status: 400 };
  if (q !== null && q.trim() === "") return { status: 400 };
  const file = params.get("file");
  const filters = {
    type,
    files: file === null ? null : expandPaths(root, [file]),
    stale: params.get("stale") === "1",
  };
  const body = await storeBody(root, async (memory) => {
    if (q !== null) {
      const vector = await queryVector(memory, q);
      const related = readCodeDb(root, (db) => relatedFiles(db, q));
      const hits = memory.search({
        ...filters,
        text: q,
        vector,
        sinceMs: null,
        limit: PAGE,
        related: { ...related, seeds: expandPaths(root, related.seeds) },
      });
      return {
        rows: hits.map((hit) => hit.line),
        next: null,
        mode: vector !== null ? "hybrid" : "keyword",
      };
    }
    const page = pageOf(
      memory.list({
        ...filters,
        limit: PAGE + 1,
        before: before && { createdAtMs: before.ms, id: before.id },
      }),
      PAGE,
      (line: ObservationLine) => `${line.createdAtMs}:${line.id}`,
    );
    return page;
  });
  return { status: 200, body };
}

/** `GET …/observations/<oid>`: the whole observation. */
async function observation(root: string, oid: string): Promise<Answer> {
  const id = parseId(oid);
  if (id === null) return { status: 400 };
  const body = await storeBody(root, (memory) => memory.get([id])[0] ?? null);
  return body === null ? { status: 404 } : { status: 200, body };
}

/** `GET …/proposals`: one page of proposals in every state or in `state`, newest first. */
async function proposals(root: string, params: URLSearchParams): Promise<Answer> {
  const beforeParam = params.get("before");
  const beforeId = beforeParam === null ? null : parseId(beforeParam);
  const state = params.get("state");
  if (beforeParam !== null && beforeId === null) return { status: 400 };
  if (state !== null && !isProposalState(state)) return { status: 400 };
  const body = await storeBody(root, (memory) =>
    pageOf(memory.proposalRows({ state, beforeId, limit: PAGE + 1 }), PAGE, (row: ProposalRow) =>
      String(row.id),
    ),
  );
  return { status: 200, body };
}

/** `GET …/stale`: one page of stale-flagged observations, newest flag first. */
async function stale(root: string, params: URLSearchParams): Promise<Answer> {
  const beforeParam = params.get("before");
  const before = beforeParam === null ? null : parseCursor(beforeParam);
  if (beforeParam !== null && before === null) return { status: 400 };
  const body = await storeBody(root, (memory) =>
    pageOf(
      memory.staleRows({
        before: before && { staleAtMs: before.ms, id: before.id },
        limit: PAGE + 1,
      }),
      PAGE,
      (row: StaleRow) => `${row.staleAtMs}:${row.id}`,
    ),
  );
  return { status: 200, body };
}

/** `GET …/consolidations`: one page of consolidation runs, newest first. */
async function consolidations(root: string, params: URLSearchParams): Promise<Answer> {
  const beforeParam = params.get("before");
  const beforeId = beforeParam === null ? null : parseId(beforeParam);
  if (beforeParam !== null && beforeId === null) return { status: 400 };
  const body = await storeBody(root, (memory) =>
    pageOf(memory.consolidationRows({ beforeId, limit: PAGE + 1 }), PAGE, (row: ConsolidationRow) =>
      String(row.id),
    ),
  );
  return { status: 200, body };
}

/** `GET …/health`: the project's `HealthSummary`. */
async function health(root: string): Promise<Answer> {
  return { status: 200, body: await captureSummary(root, loadConfig(path.join(root, CRANK_DIR))) };
}

/** `GET …/activity`: one `ActivityDay` per local day of the window, or the store's note. */
async function activity(root: string, params: URLSearchParams): Promise<Answer> {
  const days = ACTIVITY_DAYS.find((d) => String(d) === params.get("days"));
  if (days === undefined) return { status: 400 };
  const start = windowStart(Date.now(), days);
  const body = await storeBody(root, (memory) => ({
    days: activityDays(memory.activity(start.getTime()), start, days),
  }));
  return { status: 200, body };
}

/** `GET …/usage`: the Usage view's metrics over the log; a store that does not open gives no titles, and its note. */
async function usage(root: string, params: URLSearchParams): Promise<Answer> {
  const days = ACTIVITY_DAYS.find((d) => String(d) === params.get("days"));
  const manual = params.get("manual") ?? "0";
  if (days === undefined || (manual !== "0" && manual !== "1")) return { status: 400 };
  // A new line, never an assignment: readUsage hands back cached lines until the file changes.
  const events = readUsage(path.dirname(memoryPath(root))).map((line) =>
    line.channel === "file-history"
      ? { ...line, empty: line.empty.filter((p) => isProjectFile(root, p)) }
      : line,
  );
  const opts = { nowMs: Date.now(), days, manual: manual === "1" };
  const read = await readStore(root, (memory) =>
    usageMetrics(events, {
      ...opts,
      titles: (ids) => new Map(memory.get(ids).map((o) => [o.id, o.title])),
      observationCount: memory.stats(EMBED_MODEL, 0).observations,
    }),
  );
  if (read.status === "open") return { status: 200, body: read.value };
  return {
    status: 200,
    body: {
      ...usageMetrics(events, { ...opts, titles: () => new Map(), observationCount: 0 }),
      note: STORE_TEXT[read.status].note,
    },
  };
}

/** The answer for a route under `/api/projects/<id>`, or null when no route matches. */
async function projectRoute(
  project: Project,
  route: string,
  params: URLSearchParams,
): Promise<Answer | null> {
  if (route === "/observations") return observations(project.root, params);
  if (route === "/proposals") return proposals(project.root, params);
  if (route === "/stale") return stale(project.root, params);
  if (route === "/consolidations") return consolidations(project.root, params);
  if (route === "/health") return health(project.root);
  if (route === "/usage") return usage(project.root, params);
  if (route === "/activity") return activity(project.root, params);
  const one = /^\/observations\/([^/]*)$/.exec(route);
  if (one) return observation(project.root, one[1]!);
  return null;
}

function sendAnswer(res: http.ServerResponse, answer: Answer): void {
  if (answer.body === undefined) {
    res.writeHead(answer.status).end();
    return;
  }
  const json = JSON.stringify(answer.body);
  res.writeHead(answer.status, { "Content-Type": "application/json; charset=utf-8" }).end(json);
}

function unauthorized(res: http.ServerResponse): void {
  res.writeHead(401, { "Content-Type": "text/plain; charset=utf-8" }).end(UNAUTHORIZED_BODY);
}

function answerInternalError(res: http.ServerResponse): void {
  if (res.headersSent) return void res.destroy();
  res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" }).end(INTERNAL_ERROR_BODY);
}

/** The request target as a URL, or null when it is none, such as `//`. */
function parseUrl(req: http.IncomingMessage): URL | null {
  try {
    return new URL(req.url ?? "/", "http://127.0.0.1");
  } catch {
    return null;
  }
}

function refuseHost(req: http.IncomingMessage, res: http.ServerResponse, port: number): boolean {
  if (req.headers.host === `127.0.0.1:${port}` || req.headers.host === `localhost:${port}`) {
    return false;
  }
  res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" }).end(FORBIDDEN_HOST_BODY);
  return true;
}

function refuseMethod(req: http.IncomingMessage, res: http.ServerResponse): boolean {
  if (req.method === "GET" || req.method === "HEAD") return false;
  res.writeHead(405, { Allow: "GET, HEAD" }).end();
  return true;
}

/** Trades `/?token=` for the session cookie, or answers 401 for a wrong token. */
function tradeToken(res: http.ServerResponse, url: URL, token: string): boolean {
  const given = url.searchParams.get("token");
  if (url.pathname !== "/" || given === null) return false;
  if (!sameToken(given, token)) {
    unauthorized(res);
    return true;
  }
  res
    .writeHead(303, {
      Location: "/",
      "Set-Cookie": `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/`,
    })
    .end();
  return true;
}

function refuseCookie(req: http.IncomingMessage, res: http.ServerResponse, token: string): boolean {
  const cookie = cookieValue(req.headers.cookie, COOKIE);
  if (cookie !== null && sameToken(cookie, token)) return false;
  unauthorized(res);
  return true;
}

function serveProjects(res: http.ServerResponse, url: URL): boolean {
  if (url.pathname !== "/api/projects") return false;
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" }).end(projectsBody());
  return true;
}

function updateStatus(): UpdateStatus {
  const state = readUpdateState();
  const latest = state.latest && {
    version: state.latest.version,
    releasedAt: state.latest.releasedAt,
    notesUrl: `${releaseBase()}/tag/${state.latest.tag}`,
  };
  return {
    installed: currentVersion(),
    installedCopy: installedCopy(),
    latest,
    available: updateAvailable(state),
    checkedAtMs: state.checkedAtMs,
    error: state.error,
    auto: state.auto,
    checkDaily: state.checkDaily,
    behind: laggingProjects(currentVersion()),
  };
}

function serveUpdates(res: http.ServerResponse, url: URL): boolean {
  if (url.pathname !== "/api/updates") return false;
  sendAnswer(res, { status: 200, body: updateStatus() });
  return true;
}

function serveUntouched(res: http.ServerResponse, url: URL): boolean {
  if (url.pathname !== "/api/untouched") return false;
  sendAnswer(res, { status: 200, body: { repos: readUntouched() } });
  return true;
}

function serveProjectRoute(res: http.ServerResponse, url: URL): boolean {
  const scoped = /^\/api\/projects\/([^/]+)(\/.*)$/.exec(url.pathname);
  if (!scoped) return false;
  const project = projectById(scoped[1]!);
  if (project === null) {
    res.writeHead(404).end();
    return true;
  }
  projectRoute(project, scoped[2]!, url.searchParams)
    .then((answer) => sendAnswer(res, answer ?? { status: 404 }))
    .catch(() => answerInternalError(res));
  return true;
}

function serveStatic(res: http.ServerResponse, url: URL, distDir: string): void {
  const file = staticFile(distDir, url.pathname);
  if (file === null) {
    res.writeHead(404).end();
    return;
  }
  const type = CONTENT_TYPES[path.extname(file)] ?? "application/octet-stream";
  if (file === path.join(path.resolve(distDir), "index.html")) {
    res.setHeader("Cache-Control", "no-store");
  }
  const body = fs.readFileSync(file);
  res.writeHead(200, { "Content-Type": type }).end(body);
}

export async function serveDashboard(opts: {
  port: number;
  distDir: string;
  token: string;
  checkEveryMs: number;
}): Promise<{ port: number; close(): Promise<void> }> {
  const handle = (req: http.IncomingMessage, res: http.ServerResponse) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    if ((req.url ?? "").startsWith("/api/")) res.setHeader("Cache-Control", "no-store");
    const port = (server.address() as AddressInfo).port;
    if (refuseHost(req, res, port)) return;
    if (refuseMethod(req, res)) return;
    const url = parseUrl(req);
    if (url === null) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" }).end(BAD_REQUEST_BODY);
      return;
    }
    if (tradeToken(res, url, opts.token)) return;
    if (refuseCookie(req, res, opts.token)) return;
    if (serveProjects(res, url)) return;
    if (serveUpdates(res, url)) return;
    if (serveUntouched(res, url)) return;
    if (serveProjectRoute(res, url)) return;
    serveStatic(res, url, opts.distDir);
  };
  const server = http.createServer((req, res) => {
    try {
      handle(req, res);
    } catch {
      answerInternalError(res);
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  // A tick while this server's own check is pending skips, so each due check fetches once.
  let checking = false;
  const checkIfDue = () => {
    if (checking || !checkDue(readUpdateState(), Date.now())) return;
    checking = true;
    // checkNow records its own failures; a throw here means update.json could not be written.
    void checkNow()
      .catch(() => {})
      .finally(() => (checking = false));
  };
  checkIfDue();
  const timer = setInterval(checkIfDue, opts.checkEveryMs);
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise((resolve) => {
        clearInterval(timer);
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
