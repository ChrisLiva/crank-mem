# Plan 015: pre-edit stops looking up callers once its three-symbol cap is full

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report; do not improvise. When done, update the status row for this plan
> in `plans/README.md`, unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**: `git diff --stat f3a2e77..HEAD -- src/hooks/pre-edit.ts tests/pre-edit.test.ts`
> If either file changed since this plan was written, compare the "Current
> state" excerpts against the live code before proceeding. On a mismatch,
> treat it as a STOP condition.

## Status

- **Priority**: P3
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: perf
- **Planned at**: commit `f3a2e77`, 2026-12-16

## Why this matters

`src/hooks/pre-edit.ts` runs as a Claude Code `PreToolUse` hook on every `Edit` and `Write`, and as a Codex hook on `apply_patch`. The agent's edit waits until the hook exits. For each symbol the edit touches, the hook resolves every caller through the code graph (`callersOf`) and every contract consumer (`consumersOf`). It does this before checking the cap of 3 symbols per hook call. A `Write` that rewrites a whole file can touch dozens of symbols, so the hook pays for dozens of caller resolutions in order to show three.

Measured on the planning machine with a graphed project of 30 functions, each called 30 times:

- a `Write` changing all 30 functions: median **52 ms** per hook run;
- a `Write` changing 1 function: median **36 ms**.

The extra 16 ms is spent on symbols that can never be shown, and it grows with the number of call sites in a large repo. After this plan a whole-file `Write` costs about the same as a one-symbol one. The symbols shown, their arms (the shown/silent half-split of ADR 0019) and the follow-through metric all stay exactly the same.

## Current state

- `src/hooks/pre-edit.ts`: the hook. `planSymbols` (lines 242-267) decides each touched symbol's fate, and `pushOf` (lines 209-234) is the expensive lookup.
- `tests/pre-edit.test.ts`: black-box tests of the hook, run as a child process through `runHook`.
- `src/cli/usage-metrics.ts`: `editFollowThrough` (lines 221-241) is the only metric over edit-push usage lines.

`src/hooks/pre-edit.ts:209-220`, the lookup:

```ts
/** A symbol's text and the distinct files it names, or null when no other file calls it and no line consumes it. */
function pushOf(
  db: sqlite.DatabaseSync,
  root: string,
  row: SymbolRow,
  rel: string,
): { text: string; files: string[] } | null {
  const sites = callersOf(db, [row]).resolved.filter((site) => site.path !== rel);
  const tests = sites.filter((site) => TEST_PATH.test(site.path));
  const others = sites.filter((site) => !TEST_PATH.test(site.path));
  const { consumers } = consumersOf(db, root, row, "short");
  if (sites.length === 0 && consumers.length === 0) return null;
```

`src/hooks/pre-edit.ts:242-267`, the decision. Note that `pushOf` runs (line 255) **before** the cap check (line 257):

```ts
/** Each touched symbol's decision; the first `room` with something to show take an arm, the rest are over the cap. `room` is what MAX_SYMBOLS leaves for the whole hook call. */
function planSymbols(
  db: sqlite.DatabaseSync,
  edit: Edit,
  rows: SymbolRow[],
  seen: string[],
  room: number,
): Planned[] {
  let reached = 0;
  return rows.map((row) => {
    const key = `edit:${edit.abs}#${row.qualified}`;
    const none = { name: row.qualified, arm: null, files: [], key, text: null };
    if (seen.includes(key)) return { ...none, skip: "seen" };
    const push = pushOf(db, edit.root, row, edit.rel);
    if (push === null) return { ...none, skip: "no-callers" };
    if (++reached > room) return { ...none, skip: "over-cap" };
    const arm = armOf(edit.session, edit.rel, row.qualified);
    return {
      ...none,
      arm,
      files: push.files,
      skip: null,
      text: arm === "shown" ? push.text : null,
    };
  });
}
```

`room` is `MAX_SYMBOLS` (3, line 42) minus what earlier files in the same hook call armed. See `main`, `src/hooks/pre-edit.ts:393-399`:

```ts
  let room = MAX_SYMBOLS;
  for (const edit of editsOf(payload, ctx.cwd)) {
    const push = pushFor(edit, payload, room);
    if (push === null) continue;
    pushes.push(push);
    room -= push.armed;
  }
```

### What the change does, and why it is safe

The new order is: check `seen`; then, if the room is full, record `over-cap` **without** calling `pushOf`; otherwise call `pushOf` as before.

- **Same symbols take an arm.** Today a row takes an arm when its push is non-null and it is among the first `room` such rows. Under the new order a row is only looked up while fewer than `room` rows have an arm, so exactly the same rows take arms. `armOf` is unchanged, so the shown/silent split is unchanged.
- **One label changes.** A row that comes *after* the room is full, and that has no callers, was recorded `skip: "no-callers"`. It will now be recorded `skip: "over-cap"`, because the hook no longer looks it up. A row with no callers *before* the cap fills still records `no-callers` and still does not use up room.
- **No metric reads the label.** The only reader of edit-push symbols outside tests is `editFollowThrough`. It skips every symbol whose `arm` is `null` or whose `files` is empty. Both `no-callers` and `over-cap` rows have `arm: null` and `files: []`, so its counts do not change. `src/cli/usage-metrics.ts:208-219`:

  ```ts
  /** The pairs `l` opens: each pushed or withheld symbol with a file, once per session, path and name. */
  function openedPairs(l: Line<"edit-push">, counted: Set<string>, result: EditResult): EditPair[] {
    const pairs: EditPair[] = [];
    for (const s of l.symbols) {
      const key = `${l.session}\0${l.path}\0${s.name}`;
      if (s.arm === null || s.files.length === 0 || counted.has(key)) continue;
  ```

  At `f3a2e77`, running `grep -rn 'no-callers\|over-cap' src scripts dashboard/src` finds the strings only in `src/hooks/pre-edit.ts`. The only other hits are in `tests/pre-edit.test.ts` (lines 155, 268, 302).

### Settled decisions to honour

- ADR 0019 (`docs/adr/0019-pre-edit-channels.md`): half the symbols stay silent by session hash so the usage lines can compare the two arms. Do not change `armOf`, `MAX_SYMBOLS` or what is shown.
- Hooks are advisory-only: every path exits 0 (`runAdvisoryHook`), and hooks import only `node:` modules. This change adds no import.
- Comments keep only a current constraint. Update the doc comment on `planSymbols` to say what the code now does; add no other comment.

### Existing test that pins the cap

`tests/pre-edit.test.ts:254-269` (inside `test("a push stops at 1,024 bytes per symbol and three symbols per call", …)`, which starts at line 227):

```ts
    const four = graphProject({
      "src/four.ts": [1, 2, 3, 4].map((n) => `export function f${n}() { return ${n}; }\n`).join(""),
      "src/five.ts": [5, 6].map((n) => `export function f${n}() { return ${n}; }\n`).join(""),
      "src/use.ts": `import { f1, f2, f3, f4 } from "./four";\nimport { f5, f6 } from "./five";\nexport function use() {\n  f1();\n  f2();\n  f3();\n  f4();\n  f5();\n  f6();\n}\n`,
    });
    const home = makeCrankHome();
    const old = fs.readFileSync(path.join(four, "src/four.ts"), "utf-8");
    const capped = edit(four, home, "src/four.ts", old);
    expect(capped.status).toBe(0);
    const symbols = pushes(four).at(-1)!.symbols;
    expect(symbols.map((s: { name: string; skip: string | null }) => [s.name, s.skip])).toEqual([
      ["f1", null],
      ["f2", null],
      ["f3", null],
      ["f4", "over-cap"],
    ]);
```

Every symbol in that fixture has a caller, so this test passes unchanged after the fix. `edit(root, home, file, old)` is defined at `tests/pre-edit.test.ts:34-47`. Passing the whole file text as `old` touches every function in it. `pushes(root)` (`:65-67`) returns the project's edit-push usage lines.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Pre-edit tests | `bun test tests/pre-edit.test.ts` | all pass (12 tests at `f3a2e77`) |
| Usage metric tests | `bun test tests/usage-metrics.test.ts` | all pass |
| Typecheck | `bun run typecheck` | exit 0 |
| Format | `bun run format` then `bun run format:check` | exit 0 |
| Lint gate | `bun run lint:health` | exit 0 (warnings normal) |
| Full suite | `caffeinate -i bun run test` | 0 fail (baseline at `f3a2e77`: 1,382 + 50 pass) |

Tests need `crank-mem setup` run once on the machine. It has been run on the planning machine.

## Scope

**In scope** (the only files you should modify):
- `src/hooks/pre-edit.ts`
- `tests/pre-edit.test.ts`

**Out of scope** (do NOT touch):
- `src/hooks/lib/code-graph.ts` (`callersOf`, `resolveCall`) and `src/hooks/lib/contracts.ts` (`consumersOf`). Making each lookup cheaper is a separate, riskier change. This plan only avoids lookups whose result is thrown away.
- `armOf`, `MAX_SYMBOLS`, `MAX_BYTES`, `GRAPH_WAIT_MS`, and the text `pushOf` builds.
- `src/cli/usage-metrics.ts` and `src/hooks/lib/usage.ts`. The usage line shape does not change.
- This repo's own `.crank/` directory. The measurement below runs entirely in temp dirs.

## Git workflow

- Branch: `advisor/015-pre-edit-cap-first`
- Conventional Commits that explain why, e.g. `perf(hooks): skip the caller lookup for symbols past the edit push cap`. Compare `perf(text): cut a passage preview only for the hits returned` in the log.
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: Measure the hook before the change

Write this file **outside the repo** at `$TMPDIR/crank-timing/pre-edit-timing.test.ts`. It uses the repo's test helpers, which give every run temp homes, so it never writes the repo's `.crank/`.

```sh
mkdir -p "$TMPDIR/crank-timing"
cat > "$TMPDIR/crank-timing/pre-edit-timing.test.ts" <<'EOF'
import { test } from "bun:test";
import * as path from "node:path";
import { graphProject, makeCrankHome, runHook } from "@REPO@/tests/helpers.ts";
import { claudePreWrite } from "@REPO@/tests/fixtures/payloads.ts";

const FNS = 30;
const CALLER_FILES = 15;
const names = [...Array(FNS).keys()].map((i) => `f${i}`);
const wide = names.map((n, i) => `export function ${n}(): number {\n  return ${i};\n}\n`).join("");
const files: Record<string, string> = { "src/wide.ts": wide };
for (let c = 0; c < CALLER_FILES; c++) {
  files[`src/use${c}.ts`] =
    `import { ${names.join(", ")} } from "./wide";\nexport function use${c}() {\n` +
    names.map((n) => `  ${n}();\n  ${n}();\n`).join("") + "}\n";
}

test("pre-edit timing on a Write", () => {
  const root = graphProject(files);
  const content = process.env.ONE
    ? wide.replace("return 0;", "return 10;")
    : wide.replaceAll("return ", "return 1 + ");
  const ms: number[] = [];
  for (let i = 0; i < 7; i++) {
    const payload = claudePreWrite(root, path.join(root, "src/wide.ts"), content, { sessionId: `timing-${i}` });
    const t = performance.now();
    const run = runHook("src/hooks/pre-edit.ts", JSON.stringify(payload), root, { CRANK_HOME: makeCrankHome() });
    ms.push(performance.now() - t);
    if (run.status !== 0) throw new Error(`hook exited ${run.status}: ${run.stderr}`);
  }
  ms.sort((a, b) => a - b);
  console.log(`PRE_EDIT_MEDIAN_MS ${Math.round(ms[3]!)} (runs ${ms.map(Math.round).join(",")})`);
}, 120_000);
EOF
sed -i.bak "s#@REPO@#$PWD#g" "$TMPDIR/crank-timing/pre-edit-timing.test.ts" && rm "$TMPDIR/crank-timing/pre-edit-timing.test.ts.bak"
```

Run it from the repo root. The repo's `bunfig.toml` preload applies because the working directory is the repo:

```sh
bun test "$TMPDIR/crank-timing/pre-edit-timing.test.ts" 2>&1 | grep PRE_EDIT
ONE=1 bun test "$TMPDIR/crank-timing/pre-edit-timing.test.ts" 2>&1 | grep PRE_EDIT
```

Write down both medians as `BEFORE_WHOLE` and `BEFORE_ONE`.

**Verify**:
- Each command prints one `PRE_EDIT_MEDIAN_MS <n>` line.
- `BEFORE_WHOLE` is clearly above `BEFORE_ONE`. On the planning machine they were 52 and 36.
- `git status --short` shows no change in the repo.

### Step 2: Add the test that pins the new labels, and watch it fail

In `tests/pre-edit.test.ts`, add a new test inside the same `describe` block, right after `test("a push stops at 1,024 bytes per symbol and three symbols per call", …)`:

```ts
  test("symbols past the cap are not looked up, and an uncalled one before it takes no room", () => {
    const mix = graphProject({
      "src/mix.ts": ["u0", "f1", "f2", "f3", "u4", "f5"]
        .map((n, i) => `export function ${n}() { return ${i}; }\n`)
        .join(""),
      "src/use.ts": `import { f1, f2, f3, f5 } from "./mix";\nexport function use() {\n  f1();\n  f2();\n  f3();\n  f5();\n}\n`,
    });
    const old = fs.readFileSync(path.join(mix, "src/mix.ts"), "utf-8");
    const run = edit(mix, makeCrankHome(), "src/mix.ts", old);
    expect(run.status).toBe(0);
    const symbols = pushes(mix).at(-1)!.symbols;
    expect(
      symbols.map((s: { name: string; arm: string | null; skip: string | null }) => [
        s.name,
        s.arm !== null,
        s.skip,
      ]),
    ).toEqual([
      ["u0", false, "no-callers"],
      ["f1", true, null],
      ["f2", true, null],
      ["f3", true, null],
      ["u4", false, "over-cap"],
      ["f5", false, "over-cap"],
    ]);
  }, 30_000);
```

**Verify**: `bun test tests/pre-edit.test.ts -t "past the cap are not looked up"` fails. The only mismatch is `u4`: the received value is `"no-callers"` and the expected value is `"over-cap"`. If anything else in the array differs, STOP.

### Step 3: Check the cap before the lookup

In `src/hooks/pre-edit.ts`, change `planSymbols` (lines 242-267) to:

```ts
/** Each touched symbol's decision; the first `room` with something to show take an arm, and once they have, the rest read over-cap without a caller lookup. `room` is what MAX_SYMBOLS leaves for the whole hook call. */
function planSymbols(
  db: sqlite.DatabaseSync,
  edit: Edit,
  rows: SymbolRow[],
  seen: string[],
  room: number,
): Planned[] {
  let reached = 0;
  return rows.map((row) => {
    const key = `edit:${edit.abs}#${row.qualified}`;
    const none = { name: row.qualified, arm: null, files: [], key, text: null };
    if (seen.includes(key)) return { ...none, skip: "seen" };
    if (reached >= room) return { ...none, skip: "over-cap" };
    const push = pushOf(db, edit.root, row, edit.rel);
    if (push === null) return { ...none, skip: "no-callers" };
    reached++;
    const arm = armOf(edit.session, edit.rel, row.qualified);
    return {
      ...none,
      arm,
      files: push.files,
      skip: null,
      text: arm === "shown" ? push.text : null,
    };
  });
}
```

Nothing else in the file changes.

**Verify**:
- `bun test tests/pre-edit.test.ts` passes: all 12 existing tests plus the new one.
- `bun test tests/usage-metrics.test.ts` passes.

### Step 4: Measure again

Re-run both commands from Step 1 and record `AFTER_WHOLE` and `AFTER_ONE`.

**Verify**:
- `AFTER_WHOLE` ≤ 0.85 × `BEFORE_WHOLE`. On the planning machine, expect about 37–40 against 52.
- `AFTER_ONE` is within ±5 ms of `BEFORE_ONE`.

Then delete the timing file with `rm -r "$TMPDIR/crank-timing"`.

### Step 5: Gates and commit

**Verify**:
- `bun run typecheck` exits 0.
- `bun run format` then `bun run format:check` exits 0.
- `bun run lint:health` exits 0.
- `caffeinate -i bun run test` reports 0 fail.
- `grep -rn '"no-callers"\|"over-cap"' src scripts dashboard/src` prints only lines in `src/hooks/pre-edit.ts`.
- `git status --short` lists only the two in-scope files.

Commit, and put the before and after medians in the commit body.

## Test plan

- New test in `tests/pre-edit.test.ts`: `"symbols past the cap are not looked up, and an uncalled one before it takes no room"`. It covers three things:
  - an uncalled symbol before the cap still reads `no-callers` and takes no room (`u0`);
  - the three called symbols take arms (`f1`–`f3`);
  - an uncalled symbol (`u4`) and a called symbol (`f5`) past the cap both read `over-cap` and take no arm.
- The test is modelled on the `four` block at `tests/pre-edit.test.ts:254-269`.
- These existing tests must still pass unchanged:
  - the cap test (`f4` `over-cap`);
  - the cross-file cap (`f6` `over-cap`, line 302);
  - the seen marks (lines 271-276);
  - the `uncalled` → `no-callers` case (line 155).

## Done criteria

- [ ] `bun test tests/pre-edit.test.ts` shows 0 fail, with 13 tests
- [ ] `bun test tests/usage-metrics.test.ts` shows 0 fail
- [ ] In `src/hooks/pre-edit.ts`, `grep -n 'if (reached >= room) return { ...none, skip: "over-cap" };'` matches once, on a line before `grep -n 'const push = pushOf(db, edit.root, row, edit.rel);'`
- [ ] `grep -c '++reached > room' src/hooks/pre-edit.ts` prints `0`
- [ ] `AFTER_WHOLE ≤ 0.85 × BEFORE_WHOLE`, with both numbers in the commit body
- [ ] `bun run typecheck`, `bun run format:check` and `bun run lint:health` exit 0
- [ ] `caffeinate -i bun run test` reports 0 fail
- [ ] `git status --short` shows only `src/hooks/pre-edit.ts` and `tests/pre-edit.test.ts`
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back, without improvising, if:

- The drift check shows either in-scope file changed and `planSymbols` no longer matches the excerpt.
- In Step 2 the new test fails on anything other than `u4`'s label. That would mean the plan's reading of the current order is wrong.
- `grep -rn 'no-callers\|over-cap' src scripts dashboard/src` finds a reader outside `src/hooks/pre-edit.ts`, such as a dashboard view or script that counts skip reasons. The label change would then alter what it reports, and the maintainer must decide.
- Any existing test in `tests/pre-edit.test.ts` changes outcome. The fix must not change which symbols are shown or armed.
- Step 4 shows no improvement (`AFTER_WHOLE > 0.85 × BEFORE_WHOLE`). Report the numbers rather than tuning anything else.

## Maintenance notes

- The `over-cap` label now means "not looked up because the cap was full". It no longer means "had callers, but the cap was full". Anyone who later counts skip reasons from `usage.jsonl` must read it that way. That is worth one sentence in `docs/adr/0019-pre-edit-channels.md` if the maintainer starts reporting skip reasons. This plan does not edit the ADR.
- The lookup for each symbol that still gets one (`callersOf` and `consumersOf`) has no time limit of its own. `GRAPH_WAIT_MS` bounds only the wait for a writer. A follow-up could add a deadline inside `callersOf` for very common names. That was left out here because it changes what is shown.
- A reviewer should check that the new early return comes after the `seen` check. That keeps a seen symbol labelled `seen` even when the room is full, as before.
