# Plan 002: A small delta held back by an over-limit record is digested, so the session's position always moves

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
> mismatch, treat it as a STOP condition. Plan 011 also edits
> `src/daemon/digest-job.ts` (the `anchorShare` function, far from the lines
> this plan changes); if 011 landed first the drift check shows it, and that is
> expected — re-check only the excerpts quoted below.

## Status

- **Priority**: P1
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: bug
- **Planned at**: commit `f3a2e77`, 2026-12-16

## Why this matters

crank-mem digests each Claude Code session in stretches ("deltas"): the daemon runs `crank-mem job <stem>`, which renders the transcript records after the session's stored position (`distill`), sends them to `claude -p`, stores the result in `.crank/memory.db`, and moves the stored position forward. A delta is capped at `MAX_DELTA_CHARS` (400,000) characters, and a delta under `MIN_DELTA_CHARS` (2,000) is skipped to avoid paying for a model run on almost nothing.

The two rules collide. When a short stretch (say a 300-character reply) is followed by one very large record (a user message pasting a 400k-character log — user text is not capped), `distill` keeps the short stretch, stops before the big record and marks the delta `truncated`. The job sees fewer than 2,000 characters, deletes the spool entry and returns without moving the position. Every later Stop hook re-spools the session and the same thing happens. **Nothing after that point in the session is ever digested, and it never reaches `sessions.db` either.** The failure is silent and permanent.

After this plan, a truncated delta is digested even when it is small, so the position moves to just before the big record. The next run starts at the big record, which `distill` already handles ("a lone over-limit record goes alone, cut").

## Current state

- `src/daemon/digest-job.ts` — the `crank-mem job <stem>` command: one digest of one spool entry.
- `src/daemon/transcript.ts` — `distill`, the transcript reader. **Not changed by this plan**; quoted so you understand the contract.
- `tests/digest-job.test.ts` — black-box tests of the job, run as a child process against a fake `claude`.

The size limits, `src/daemon/digest-job.ts:55-56`:

```ts
export const MAX_DELTA_CHARS = 400_000;
export const MIN_DELTA_CHARS = 2_000;
```

The early exit that strands the session, `src/daemon/digest-job.ts:107-117`:

```ts
  const { timeoutMs } = opts;
  const pos = memory.position(stem);
  const d = distill(entry.transcriptPath, pos, MAX_DELTA_CHARS);
  if (pos === null && unreadable(entry.transcriptPath, d)) {
    settleEntry(stem, entry.updatedAt, "park");
    return 0;
  }
  if (d.text.length < MIN_DELTA_CHARS || d.next === null) {
    settleEntry(stem, entry.updatedAt, "delete");
    return 0;
  }
```

What a successful digest does with `truncated`, `src/daemon/digest-job.ts:145-157`. Note line 155: a truncated delta keeps its spool entry, so the daemon runs the job again on its next sweep and the rest of the session is digested from the new position. This is the path the fix relies on:

```ts
  try {
    if (
      appendEntry(memory, own, {
        ...base,
        head: sessionHead(entry, d.next.timestamp),
        expected: pos,
        costUsd: r.costUsd,
      })
    ) {
      keepText(entry.projectRoot, memory, stem, pos, d.next, d.prose);
      if (!d.truncated) settleEntry(stem, entry.updatedAt, "delete");
      written.push({ root: entry.projectRoot, memory });
    }
```

How `distill` sets `truncated`, `src/daemon/transcript.ts:127-139` — when something is already kept, the record that does not fit is held back (`return false`, the loop at line 102 breaks, `next` stays at the last kept record); when nothing is kept yet, the record goes alone, cut:

```ts
/** Adds a record's text to `kept`; false when `maxChars` holds the record back. */
function keep(kept: Kept, text: string, maxChars: number): boolean {
  const added = (kept.parts.length ? BLOCK_SEP.length : 0) + text.length;
  if (kept.length + added <= maxChars) {
    kept.parts.push(text);
    kept.length += added;
    return true;
  }
  kept.truncated = true;
  if (kept.parts.length) return false;
  kept.parts.push(cut(text, maxChars)); // a lone over-limit record goes alone, cut
  return true;
}
```

User text is not capped (only tool inputs and results are), `src/daemon/transcript.ts:279-283`:

```ts
function renderText(b: Block, r: Rec, role: string, calls: Map<string, Call>): Rendered | null {
  if (typeof b.text !== "string") return null;
  const text = clean(b.text);
  if (!text.trim()) return null;
  const line = `${role}\n${text}`;
```

Session text: `keepText` (`src/daemon/digest-job.ts:169-195`) stores the delta's prose in `.crank/sessions.db` through `src/daemon/text-store.ts` (the only module allowed to write `sessions.db` — do not touch it). It runs after every successful `appendEntry` regardless of `truncated`, so once the small delta is digested its prose is stored and the session's text coverage moves with it. No change is needed there.

The existing test that pins the "small delta is skipped" rule, which must keep passing, `tests/digest-job.test.ts:137-145`:

```ts
    // A delta under MIN_DELTA_CHARS: no call, entry deleted, position kept.
    const j = { root, home, fake, transcript };
    const firstPosition = savedPosition(root);
    expect(firstPosition).not.toBeNull();
    appendRecords(j.transcript, [userRecord("short-1", "2026-01-03T00:00:00.500Z", "ok")]);
    stop(j);
    expect(rerun(j).status).toBe(0);
    expect(fake.calls().length).toBe(1);
    expect(spoolFiles(home)).toEqual([]);
    expect(savedPosition(root)).toEqual(firstPosition);
```

The test to model the new one on — over-limit deltas across runs, `tests/digest-job.test.ts:189-219` (abridged; open the file to read it whole):

```ts
  test("a delta over MAX_DELTA_CHARS is digested in record-boundary parts across runs", () => {
    const words = ["one", "two", "six"].map((w) => `${w} `.repeat(37_500));
    ...
    const lone = journey(digestProject({}, temps), [{ lines: okStream(SAMPLE_DIGEST) }], {
      transcript: userRecord("huge", "2026-01-02T00:00:00.000Z", "ten ".repeat(112_500)) + "\n",
    });
    expect(lone.job.status).toBe(0);
    const stdin = lone.fake.calls()[0]!.stdin;
    expect(stdin.startsWith("[TRANSCRIPT]\n[USER]\nten ten")).toBe(true);
    expect(stdin.endsWith("...[50007 chars cut]")).toBe(true);
    expect(lone.spool).toEqual(["s1.json"]);
    expect(rerun(lone).status).toBe(0);
    expect(lone.fake.calls().length).toBe(1);
    expect(spoolFiles(lone.home)).toEqual([]);
  }, 30_000);
```

Test helpers you will use (all already imported at the top of `tests/digest-job.test.ts`):
- `journey(root, scenarios, { transcript })` (`tests/fake-claude.ts:143`) — plants spool entry `s1` with the given transcript text, then runs `crank-mem job s1` once against a fake `claude`. Returns `{ root, home, fake, job, spool, ... }`. One scenario is reused for every later call.
- `rerun(j)` (`tests/fake-claude.ts:196`) — runs `crank-mem job s1` again.
- `fake.calls()` — every `claude -p` call so far, with its `stdin`.
- `userRecord(uuid, timestamp, content)` (`tests/helpers.ts:852`) — one JSONL user record.
- `digestRequest(delta, previous, context)` from `src/daemon/digest-prompt.ts` and `BARE_CONTEXT` (top of the test file) — build the exact expected stdin.
- `readSessionText(root)` (`tests/helpers.ts:629`) — the rows of `.crank/sessions.db` (`deltas` each with `end_uuid`), or null.
- `spoolFiles(home)`, `SAMPLE_DIGEST`, `okStream`, `digestProject`, `temps`.

Conventions:
- Comments keep only a current constraint the code cannot show (exemplar: the comments inside `withLock` in `src/hooks/lib/lock.ts:154` and `:165-166`). Active voice, plain words.
- Fix at the root: the bug is the job's early-exit rule, not `distill`.
- Tests are black-box: assert on the job's exit status, the fake `claude` calls, the spool and on-disk stores, never on internals.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| One test file | `bun test tests/digest-job.test.ts` | `0 fail` |
| One test by name | `bun test tests/digest-job.test.ts -t "held back by an over-limit record"` | `1 pass`, `0 fail` |
| Typecheck | `bun run typecheck` | exit 0, no output after the two `tsc` lines |
| Format | `bun run format` then `bun run format:check` | `All matched files use the correct format.` |
| Lint | `bun run lint:health` | exit 0 (complexity warnings are normal) |
| Full suite | `caffeinate -i bun run test` | both lanes `0 fail` (baseline at f3a2e77: 1,382 + 50 pass) |

The tests need `crank-mem setup` to have been run once on the machine (it downloads the local model). It has been on the planning machine; if `tests/embedder.test.ts` fails with a missing model, run `bun src/cli/main.ts setup` once.

## Scope

**In scope** (the only files you should modify):
- `src/daemon/digest-job.ts`
- `tests/digest-job.test.ts`

**Out of scope** (do NOT touch):
- `src/daemon/transcript.ts` — `distill`'s contract (hold back a record that does not fit, send a lone over-limit record cut) is correct and other callers (`src/daemon/text-fill.ts`) depend on it.
- Capping user text in `renderText` — a separate product decision about what digests see.
- `MIN_DELTA_CHARS` and `MAX_DELTA_CHARS` values.
- `src/daemon/text-store.ts` and anything that writes `sessions.db`.
- The existing "A delta under MIN_DELTA_CHARS" assertions in the first test — they must pass unchanged.

## Git workflow

- Branch: `advisor/002-unstick-truncated-small-digests`
- Commit message style: Conventional Commits that say why, e.g. `fix(hooks): deliver the subagent brief on the subagent's first tool call`. Suggested: `fix(digest): digest a small delta an over-limit record held back, so the session moves on`.
- Do NOT push or open a PR.

## Steps

### Step 1: Write the failing test

In `tests/digest-job.test.ts`, inside `describe("digest job (black-box)", ...)`, directly after the test `"a delta over MAX_DELTA_CHARS is digested in record-boundary parts across runs"` (ends at line 219), add:

```ts
  test("a small delta held back by an over-limit record is digested, so the position moves past it", () => {
    const small = "hi ".repeat(100);
    const transcript =
      userRecord("small", "2026-01-02T00:00:00.000Z", small) +
      "\n" +
      userRecord("huge", "2026-01-02T00:00:01.000Z", "ten ".repeat(112_500)) +
      "\n";
    const j = journey(digestProject({}, temps), [{ lines: okStream(SAMPLE_DIGEST) }], {
      transcript,
    });
    expect(j.job.status).toBe(0);
    expect(j.fake.calls()[0]!.stdin).toBe(
      digestRequest(`[USER]\n${small}`, null, BARE_CONTEXT).input,
    );
    expect(j.spool).toEqual(["s1.json"]);
    expect(readSessionText(j.root)?.deltas.map((d) => d.end_uuid)).toEqual(["small"]);

    expect(rerun(j).status).toBe(0);
    const second = j.fake.calls()[1]!.stdin;
    expect(second).toContain("[TRANSCRIPT]\n[USER]\nten ten");
    expect(second.endsWith("...[50007 chars cut]")).toBe(true);
    expect(readSessionText(j.root)?.deltas.map((d) => d.end_uuid)).toEqual(["small", "huge"]);

    expect(rerun(j).status).toBe(0);
    expect(j.fake.calls().length).toBe(2);
    expect(spoolFiles(j.home)).toEqual([]);
  }, 30_000);
```

(`"[USER]\n" + 450,000 chars` is 450,007 characters; cut at 400,000 that leaves the `...[50007 chars cut]` note, the same figure the `lone` case above asserts.)

**Verify**: `bun test tests/digest-job.test.ts -t "held back by an over-limit record"` → `0 pass`, `1 fail`. The failure is at `j.fake.calls()[0]!` (undefined: no `claude` call was made), because the job deleted the entry as too small. If it fails anywhere else, or passes, STOP.

### Step 2: Exempt a truncated delta from the minimum

In `src/daemon/digest-job.ts`, change the early exit at lines 114-117 from:

```ts
  if (d.text.length < MIN_DELTA_CHARS || d.next === null) {
    settleEntry(stem, entry.updatedAt, "delete");
    return 0;
  }
```

to:

```ts
  // A truncated delta is digested however small: its position must move past the record it held back.
  if ((d.text.length < MIN_DELTA_CHARS && !d.truncated) || d.next === null) {
    settleEntry(stem, entry.updatedAt, "delete");
    return 0;
  }
```

Do not change anything else. Line 155 (`if (!d.truncated) settleEntry(...)`) already keeps the entry so the daemon re-runs the job from the new position.

**Verify**: `bun test tests/digest-job.test.ts -t "held back by an over-limit record"` → `1 pass`, `0 fail`.

### Step 3: Run the whole digest-job file and the transcript tests

**Verify**: `bun test tests/digest-job.test.ts tests/transcript.test.ts tests/session-text.test.ts` → `0 fail`. In particular the first test (`"an ok run settles the entry with one fixed-shape claude -p call..."`), whose small-delta assertions pin the unchanged rule, still passes.

### Step 4: Gates

**Verify**, in order:
- `bun run format` then `bun run format:check` → `All matched files use the correct format.`
- `bun run typecheck` → exit 0.
- `bun run lint:health` → exit 0.
- `caffeinate -i bun run test` → both lanes report `0 fail`.

Commit on the branch.

## Test plan

- New test: `"a small delta held back by an over-limit record is digested, so the position moves past it"` in `tests/digest-job.test.ts`, inside `describe("digest job (black-box)")`. It covers: the first run digests the small stretch (exact stdin), keeps the spool entry, and stores the stretch's session text ending at `small`; the second run digests the big record cut, and stores its text ending at `huge`; the third run makes no call and empties the spool.
- Regression kept: the existing small-delta assertions in the first test (`tests/digest-job.test.ts:137-145`) — an untruncated small delta still makes no call and keeps the position.
- Pattern: `tests/digest-job.test.ts:189-219`.

## Done criteria

- [ ] `bun test tests/digest-job.test.ts` → `0 fail`, and the new test is among the passes
- [ ] `grep -n "MIN_DELTA_CHARS && !d.truncated" src/daemon/digest-job.ts` → exactly one match
- [ ] `bun run typecheck`, `bun run format:check`, `bun run lint:health` all exit 0
- [ ] `caffeinate -i bun run test` → both lanes `0 fail`
- [ ] `git status --short` lists only `src/daemon/digest-job.ts` and `tests/digest-job.test.ts` (plus `plans/README.md` if you update it)
- [ ] `plans/README.md` status row for 002 updated

## STOP conditions

Stop and report back (do not improvise) if:

- The excerpts above do not match `src/daemon/digest-job.ts` lines 107-117 or 145-157 (other than line shifts from plan 011's change to `anchorShare`).
- In Step 1 the new test passes before the fix, or fails somewhere other than the first `fake.calls()[0]!` access.
- `readSessionText(j.root)` returns `null` after the first run (session text is not being written in this test setup) — report it rather than deleting the assertion.
- The second run's stdin does not contain `[TRANSCRIPT]\n[USER]\nten ten` (for example, it starts with the small record again): that means the position did not move, and the fix is not doing what this plan claims.
- Any existing test in `tests/digest-job.test.ts`, `tests/transcript.test.ts` or `tests/session-text.test.ts` fails after Step 2.
- The fix appears to need a change to `src/daemon/transcript.ts`.

## Maintenance notes

- The rule now reads: skip a delta under `MIN_DELTA_CHARS` only when it is complete. Anyone adding another early exit to `digest` must keep the invariant that a non-empty truncated delta always moves the position, or the stuck-session bug returns.
- Cost: a tiny delta followed by a huge record now costs one small model run. That trigger is rare (a single record of almost 400k characters), so the cost is negligible.
- Deferred: capping user text in `renderText` (`src/daemon/transcript.ts:279-286`) would make over-limit records rarer, but it changes what digests and session text see; it is a product decision, not part of this fix.
- Plan 011 (keep a paid digest when symbol anchoring fails) edits `anchorShare` in the same file; the two changes do not overlap.
- Reviewer: check the condition's parentheses — `d.next === null` must still exit regardless of `truncated`.
