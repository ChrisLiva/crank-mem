# Plan 011: A failed symbol check no longer throws away a paid digest

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**: `git diff --stat f3a2e77..HEAD -- src/daemon/digest-job.ts tests/digest-job.test.ts`
> If any in-scope file changed since this plan was written, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition. Plan 002 also edits
> `src/daemon/digest-job.ts` (one condition near line 114, far from
> `anchorShare`). If 002 landed first, the drift check shows it, and that is
> expected: re-check only the excerpts quoted below.

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: bug
- **Planned at**: commit `f3a2e77`, 2026-12-16

## Why this matters

The daemon runs `crank-mem job <stem>` to digest a session. The job pays for one `claude -p` run, which returns observations. Each observation can name code symbols (`{ file, name }`). The job then "anchors" those symbols: it parses the named files into `.crank/code.db` (`parseNamed`) and keeps only the symbols the code graph resolves. `parseNamed` re-throws any SQLite error that is not "busy". Nothing between it and the job's exit catches the throw. A failure there therefore ends the job with a non-zero exit after the model has already been paid, and nothing is stored, so the digest's cost is never recorded either. Examples are a corrupt page in `code.db`, an I/O error, a disk-full write or a constraint failure. The daemon treats any non-zero exit as "retry later" and never gives up, with backoff capped at 1 hour. A failure that repeats re-buys the same digest every hour, forever, and the session is never digested.

The function's own doc comment already promises the safe behaviour: a store that "cannot be read keeps none" of the symbols. After this plan, any throw while anchoring a share's symbols prints one line on stderr and stores the observations without symbols. The paid output is stored, its cost recorded, and the spool entry settled.

## Current state

- `src/daemon/digest-job.ts` is the `crank-mem job` command. The functions involved are `run`, `digest` and `anchorShare`.
- `src/cli/code-parse.ts` holds `parseNamed`, which parses named pending files into `code.db`. **Read-only for this plan.**
- `src/daemon/daemon.ts` holds the daemon's retry rule. **Read-only for this plan.**
- `tests/digest-job.test.ts` holds the black-box tests of the job.

The model call, then the anchoring, `src/daemon/digest-job.ts:124-131`:

```ts
  const r = await askClaude(digestRequest(d.text, memory.latestSummary(stem), context), {
    timeoutMs,
  });
  if (r.kind === "retry") return 1;
  if (r.kind === "stopped") return 0;
  const session: SessionKey = { id: stem, agent: "claude", transcriptPath: entry.transcriptPath };
  if (r.kind === "rejected") return rejected(memory, session, entry);
  const routed = await anchored(route(stored(r.output), at, shown, ownerOf));
```

`run` has no catch, `src/daemon/digest-job.ts:91-98`:

```ts
  const opened = openStoreForWrite(entry.projectRoot);
  if (opened.status !== "open") return 1;
  const memory = opened.memory;
  try {
    return await digest(memory, stem, entry, { timeoutMs, everyMs });
  } finally {
    memory.close();
  }
```

`anchorShare` and the promise in its doc comment, `src/daemon/digest-job.ts:208-237`:

```ts
/**
 * The share with each named symbol replaced by its qualified name in `code.db`, after the named files are parsed.
 * A symbol that resolves to none or several is dropped, and a store that is busy, has no parser or cannot be read
 * keeps none.
 */
async function anchorShare<S extends Share>(share: S): Promise<S> {
  const paths = [
    ...new Set(share.observations.flatMap((o) => (o.symbols ?? []).map((s) => s.path))),
  ];
  if (paths.length === 0) return share;
  const config = loadConfig(path.join(share.root, CRANK_DIR));
  const status = await parseNamed(share.root, config, paths, { busyMs: CODE_DB_BUSY_MS });
  const resolved =
    status !== "open"
      ? null
      : readCodeDb(share.root, (db) =>
          db === null
            ? null
            : share.observations.map((o) =>
                (o.symbols ?? []).flatMap((s) => {
                  const qualified = anchoredSymbol(db, s.path, s.qualified);
                  return qualified === null ? [] : [{ ...s, qualified }];
                }),
              ),
        );
  return {
    ...share,
    observations: share.observations.map((o, i) => ({ ...o, symbols: resolved?.[i] ?? [] })),
  };
}
```

`parseNamed` re-throws everything but busy, `src/cli/code-parse.ts:137-151`:

```ts
  try {
    const named = new Set(rels);
    const writer = prepareWriter(db);
    for (const { path: rel } of pendingFiles(db)) {
      if (!named.has(rel)) continue;
      const outcome = await parseFile(root, rel, config, writer);
      if (outcome === "no-parser" || outcome === "busy") return outcome;
    }
    return "open";
  } catch (err) {
    if (!isBusy(err)) throw err;
    return "busy";
  } finally {
    db.close();
  }
```

The write inside `parseFile` that re-throws, `src/cli/code-parse.ts:268-274`:

```ts
  try {
    return writer.commit(parsed) ? "committed" : "skipped";
  } catch (err) {
    // Another writer holds the lock past the busy wait: this file and the rest stay pending.
    if (isBusy(err)) return "busy";
    throw err;
  }
```

A grammar that throws while parsing does not escape: `extract` (`src/cli/code-parse.ts:219-239`) catches it and records it as the file's `error`. The throws that escape are SQLite errors from `pendingFiles`, `prepareWriter` or `writer.commit`. `parseNamed` has one caller, `anchorShare` (`grep -rn parseNamed src` shows only `src/daemon/digest-job.ts:5` and `:219`).

The daemon's retry rule, `src/daemon/daemon.ts:369-379`. Holds live only in the daemon's memory and the spool entry carries no failure count:

```ts
  /** Exit 0 clears the stem's hold and restarts its mid-session window; any other end holds it for --retry-ms, doubling per failure up to --retry-cap-ms. */
  private settle(stem: string, code: number | null): void {
    if (code === 0) {
      this.holds.delete(stem);
      this.midSessionFromMs.set(stem, Date.now());
      return;
    }
    const prev = this.holds.get(stem);
    const delayMs = prev ? Math.min(prev.delayMs * 2, this.opts.retryCapMs) : this.opts.retryMs;
    this.holds.set(stem, { untilMs: Date.now() + delayMs, delayMs });
  }
```

The pattern to match for "this step failed, say so and go on" is the share write in the same file, `src/daemon/digest-job.ts:513-527`:

```ts
  } catch (err) {
    shareSkipped(share.root, errorCode(err));
    return null;
  } finally {
    if (!kept) memory?.close();
  }
}

function errorCode(err: unknown): string {
  return (err as NodeJS.ErrnoException | null)?.code ?? errorMessage(err);
}

function shareSkipped(root: string, reason: string): void {
  console.error(`crank-mem: share for ${projectName(root)} skipped (${reason}).`);
}
```

`projectName`, `errorCode`, `loadConfig`, `CRANK_DIR` and `parseNamed` are already imported or defined in `src/daemon/digest-job.ts`. No new import is needed.

The test to model on, `tests/digest-job.test.ts:344-389` (`"a digest keeps the symbols it names in a listed file and drops the rest"`). It writes source files, records them in `code.db` without parsing, then scripts a digest whose observations name symbols. Its setup, `tests/digest-job.test.ts:345-365`:

```ts
    const root = digestProject({}, temps);
    const many = Array.from({ length: 10 }, (_, i) => `export function f${i}() {}\n`).join("");
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(
      path.join(root, "src/a.ts"),
      "export function run() {}\n" +
        "export class Box {\n  open() {}\n  close() {}\n}\n" +
        "export class Lid {\n  close() {}\n}\n",
    );
    fs.writeFileSync(path.join(root, "src/many.ts"), many);
    // Record the files without parsing them: the digest job parses the ones it needs.
    const opened = openCodeDb(root, "write");
    refreshFileFacts(root, loadConfig(path.join(root, CRANK_DIR)), opened.db!, Infinity);
    opened.db!.close();

    const scripted = structuredClone(SAMPLE_DIGEST);
    const [first, second] = scripted.observations;
    first!.files_read = ["src/many.ts"];
    first!.symbols = Array.from({ length: 10 }, (_, i) => ({ file: "src/many.ts", name: `f${i}` }));
    second!.symbols = [
      { file: "src/a.ts", name: "run" },
```

`openCodeDb`, `refreshFileFacts`, `loadConfig`, `CRANK_DIR`, `SAMPLE_DIGEST`, `okStream`, `journey`, `search`, `runCli`, `digestProject` and `temps` are already imported in `tests/digest-job.test.ts`.

**How the test forces the failure.** It adds a SQLite trigger to `code.db` that aborts any write of a file's parse stamp:

```sql
CREATE TRIGGER refuse_parse BEFORE UPDATE OF parsed_size ON files
BEGIN SELECT RAISE(ABORT, 'refused'); END;
```

`writer.commit` runs `UPDATE files SET parsed_size = ?, ...` (`src/cli/code-parse.ts:283-285`, inside `commit` at `:341-346`). The trigger makes it throw a SQLite constraint error, which is not busy, so `parseNamed` re-throws it. This is what a write that hits a corrupt page or a full disk does. Reads of `code.db` still work, so nothing else in the job is affected. Do not use `chmod` on `.crank/` for this. Per the repo's testing notes, a `.crank/` at mode `0o000` makes the project read as uninstalled, and the test would exercise a different path.

Conventions:
- Comments keep only a current constraint the code cannot show (exemplar: the comments inside `withLock` in `src/hooks/lib/lock.ts:154` and `:165-166`). Use active voice and plain words.
- Fix at the root: the root is the one place the anchoring can throw, `parseNamed`'s call in `anchorShare`. Other callers of code-parse (`scan`, `graph-job`) rely on `refreshGraph`'s own re-throw and must not change.
- Tests are black-box: assert exit status, the fake `claude` calls, stderr, the spool and `crank-mem get`/`search` output.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| One test by name | `bun test tests/digest-job.test.ts -t "a symbol check that throws"` | `1 pass`, `0 fail` |
| One test file | `bun test tests/digest-job.test.ts` | `0 fail` |
| Typecheck | `bun run typecheck` | exit 0 |
| Format | `bun run format` then `bun run format:check` | `All matched files use the correct format.` |
| Lint | `bun run lint:health` | exit 0 (complexity warnings are normal) |
| Full suite | `caffeinate -i bun run test` | both lanes `0 fail` (baseline at f3a2e77: 1,382 + 50 pass) |

The suite needs `crank-mem setup` run once on the machine (local model). It has been run on the planning machine.

## Scope

**In scope** (the only files you should modify):
- `src/daemon/digest-job.ts`
- `tests/digest-job.test.ts`

**Out of scope** (do NOT touch):
- `src/cli/code-parse.ts`. `parseNamed`'s and `refreshGraph`'s re-throw serves `scan` and `graph-job`, which rebuild a damaged `code.db`.
- `src/daemon/daemon.ts` and `src/hooks/lib/spool.ts`. Parking an entry after N consecutive failures would need a failure count persisted in the spool entry (`SpoolEntry`, `src/hooks/lib/spool.ts:21-29`) because the daemon's holds live only in memory. That is deferred (see Maintenance notes).
- `askClaude` / `src/daemon/gateway.ts` and the `retry` / `rejected` handling.
- `writeShares` / `openAndWrite`, which already catch.

## Git workflow

- Branch: `advisor/011-keep-paid-digest-on-anchor-failure`
- Commit message style is Conventional Commits that say why, e.g. `fix(hooks): deliver the subagent brief on the subagent's first tool call`. Suggested: `fix(digest): store a paid digest without symbols when the symbol check throws`.
- Do NOT push or open a PR.

## Steps

### Step 1: Write the failing test

In `tests/digest-job.test.ts`, inside `describe("digest job failure classes (black-box)", ...)` (starts at line 595), add:

```ts
  test("a symbol check that throws stores the paid digest without symbols and settles the entry", () => {
    const root = digestProject({}, temps);
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src/a.ts"), "export function run() {}\n");
    const opened = openCodeDb(root, "write");
    refreshFileFacts(root, loadConfig(path.join(root, CRANK_DIR)), opened.db!, Infinity);
    opened.db!.exec(
      "CREATE TRIGGER refuse_parse BEFORE UPDATE OF parsed_size ON files " +
        "BEGIN SELECT RAISE(ABORT, 'refused'); END",
    );
    opened.db!.close();

    const scripted = structuredClone(SAMPLE_DIGEST);
    scripted.observations[1]!.symbols = [{ file: "src/a.ts", name: "run" }];
    const { job, fake, spool } = journey(root, [{ lines: okStream(scripted) }]);

    expect(job.status).toBe(0);
    expect(fake.calls().length).toBe(1);
    expect(spool).toEqual([]);
    expect(job.stderr).toMatch(/crank-mem: symbol check for \S+ skipped \(/);
    expect(search(root, "EEXIST")).toMatch(/ bugfix Lock file writes retry on EEXIST\n$/);
    const got = runCli(root, ["get", "1", "2", "3"]);
    expect(got.status).toBe(0);
    expect(got.stdout).not.toContain("\nsymbols:\n");
  }, 30_000);
```

**Verify**: `bun test tests/digest-job.test.ts -t "a symbol check that throws"` gives `0 pass` and `1 fail`. The failure is at `expect(job.status).toBe(0)` (received 1, because the job threw after the model call). If it passes before the fix, or fails at a different line, STOP: the trigger did not reach `parseNamed` the way this plan assumes.

### Step 2: Catch a throwing symbol check in `anchorShare`

In `src/daemon/digest-job.ts`, add a helper directly below `anchorShare`:

```ts
/** `parseNamed`'s status for the share's named files; a throw prints one line and reads as `unreadable`. */
async function parseShareFiles(
  root: string,
  paths: string[],
): Promise<Awaited<ReturnType<typeof parseNamed>>> {
  try {
    const config = loadConfig(path.join(root, CRANK_DIR));
    return await parseNamed(root, config, paths, { busyMs: CODE_DB_BUSY_MS });
  } catch (err) {
    console.error(`crank-mem: symbol check for ${projectName(root)} skipped (${errorCode(err)}).`);
    return "unreadable";
  }
}
```

In `anchorShare`, replace these two lines (`src/daemon/digest-job.ts:218-219`):

```ts
  const config = loadConfig(path.join(share.root, CRANK_DIR));
  const status = await parseNamed(share.root, config, paths, { busyMs: CODE_DB_BUSY_MS });
```

with:

```ts
  const status = await parseShareFiles(share.root, paths);
```

Leave the rest of `anchorShare` and its doc comment as they are. The doc comment's "cannot be read keeps none" now holds for a throw too. `readCodeDb` (the next step in `anchorShare`) already turns a mid-read throw into `null`, per its doc comment in `src/hooks/lib/code-db.ts`, so it needs no catch.

If `"unreadable"` is not a member of `parseNamed`'s return type, `bun run typecheck` will say so. In that case, open `GraphRefresh` in `src/cli/code-parse.ts`, pick the member that means "cannot be read", and use that.

**Verify**: `bun test tests/digest-job.test.ts -t "a symbol check that throws"` gives `1 pass`, `0 fail`.

### Step 3: Run the whole digest-job file

**Verify**: `bun test tests/digest-job.test.ts` gives `0 fail`. This includes `"a digest keeps the symbols it names in a listed file and drops the rest"`, which proves that normal anchoring is unchanged.

### Step 4: Gates

**Verify**, in order:
- `bun run format` then `bun run format:check` prints `All matched files use the correct format.`
- `bun run typecheck` exits 0.
- `bun run lint:health` exits 0.
- `caffeinate -i bun run test` reports `0 fail` in both lanes.

Commit on the branch.

## Test plan

- New test: `"a symbol check that throws stores the paid digest without symbols and settles the entry"` in `tests/digest-job.test.ts` under `describe("digest job failure classes (black-box)")`. It forces `parseNamed` to throw with a `code.db` trigger, then asserts: exit 0, exactly one model call, the spool emptied, one stderr line naming the skip, the observations stored and searchable, and no `symbols:` block in `get`.
- Regression: the existing symbols test (`tests/digest-job.test.ts:344-389`) still resolves and drops symbols as before.
- Pattern: `tests/digest-job.test.ts:344-389` for setup, and `:595-632` for the failure-class style.

## Done criteria

- [ ] `bun test tests/digest-job.test.ts` gives `0 fail` and includes the new test
- [ ] `grep -n "parseShareFiles" src/daemon/digest-job.ts` gives 2 matches (definition and call)
- [ ] `grep -n "loadConfig(path.join(share.root" src/daemon/digest-job.ts` gives no match (the load moved into the helper)
- [ ] `bun run typecheck`, `bun run format:check` and `bun run lint:health` exit 0
- [ ] `caffeinate -i bun run test` gives `0 fail` in both lanes
- [ ] `git status --short` lists only `src/daemon/digest-job.ts` and `tests/digest-job.test.ts` (plus `plans/README.md`)
- [ ] `plans/README.md` status row for 011 updated

## STOP conditions

Stop and report back (do not improvise) if:

- The excerpts of `src/daemon/digest-job.ts:208-237` or `src/cli/code-parse.ts:137-151` do not match the live code.
- In Step 1 the test passes before the fix, or fails anywhere other than `job.status`. For example, if creating the trigger itself fails, or `fake.calls()` is empty, the trigger is breaking the job before the model call.
- After Step 2 the job still exits non-zero. That means another step after `askClaude` throws for this `code.db`. Report the stderr stack and do not add catches elsewhere.
- `parseNamed` turns out to have a caller other than `anchorShare` (`grep -rn "parseNamed" src scripts`).
- Fixing it seems to need a change to `src/cli/code-parse.ts`, `src/daemon/daemon.ts` or the spool format.

## Maintenance notes

- The class of bug is "a throw between the paid `askClaude` call and `appendEntry` loses the paid output, and the daemon re-buys it every hour". After this plan, the steps in that window and how each fails are:
  - `stored` and `route` (`src/daemon/digest-route.ts`) are pure functions over the output.
  - `anchored` now catches its one throwing call.
  - `writeShares` and `openAndWrite` already catch.
  - `appendEntry` is the store write itself, and its failure is a real failure.

  Anyone who adds a step to that window must make it fail soft the same way.
- Deferred: parking an entry after N consecutive failed runs. Today the daemon's `holds` (`src/daemon/daemon.ts:369-379`) live only in memory and the spool entry has no failure count. Adding one would change `SpoolEntry` and the hooks that write it. Revisit if another deterministic post-model failure is found.
- A reviewer should check that the stderr line matches the share-skip line's shape (`crank-mem: ... skipped (<reason>).`), and that a busy `code.db` still returns `"busy"` through the normal path rather than through the catch.
- Plan 002 edits the early-exit condition in `digest` in the same file. The two changes do not overlap.
