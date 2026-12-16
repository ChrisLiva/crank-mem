---
name: hillclimb
description: Improve one crank-mem flow against an existing eval, round by round, with a held-out split and state on disk under .crank/eval/<flow>/. Use when the user wants to hillclimb, tune a prompt, ranking weight, push rule or threshold against an eval, or cut bytes, time or cost while a score holds. In this repo it replaces /claude-api hillclimb.
---

# Hillclimb on an eval

Run the eval, read the failures, change one thing in the source, run again, until the keep rule is
met, the score stops moving or the user stops you. The result is the **test-split** change against
the baseline; the gain on cases you read while iterating is process, not result.

Read [`../build-eval/harness.md`](../build-eval/harness.md) and
[`../build-eval/audit.md`](../build-eval/audit.md) now: the run layout, the model door, and the
checklist the eval must pass before round 1.

The plan at the end of Step 2 is a pause: wait for a clear yes. After it the loop runs on its own
between check-ins, and stops only for an edit to the eval itself or, when the plan says so, for
each round's diff. In chat, one line per round: the score, the change, what is next.

## Step 0: A runnable eval

1. Find the runner, its set and its keep rule (`CLAUDE.md` → Commands, `.crank/eval/`,
   `crank-mem search "<flow> eval"`). With none, stop and run the `build-eval` skill.
2. The runner must write per-case rows and traces under `--out` (`harness.md` § The flow
   directory). A runner that prints only its report lines gains `--out` first, by moving its pass
   onto `runCases` in `scripts/eval/runner.ts`, with a test, as its own commit.
3. Run `audit.md` against the eval and report per its § 6.

## Step 0.5: Prove it can be climbed

Each check has wrecked a run somewhere; none is skipped.

- **It can see the win.** Show the noise floor, the headroom and the smallest gain worth
  shipping (`audit.md` § 5). A floor above either one means more cases, more reps or a finer
  metric before any round.
- **The mechanism is wired.** Switch off the thing being tuned and the score drops.
- **The lever reaches real use.** Count the real cases the change can move: replay the real
  searches, requests or hook payloads of past sessions with the lever at both ends and count the
  outputs that differ. A set written by a model can show a gain that real use does not hold (the
  graph weight moved 1 real search in 10, and a blind read of those found no gain). With few real
  cases, put them side by side for the user, blinded, before round 1.
- **The headline recomputes** from the rows of `baseline/results.jsonl`, by a script that prints
  ids, grades and timing only: a row also holds its case text and judge reason, and you do not
  read those for test cases.
- **The baseline failures are real.** For the lowest-scoring train cases, read output, label and
  grader reason. A wrong label or grader is fixed and the baseline re-graded before round 1; a
  case that failed on plumbing leaves the scored set.
- **The inputs hold still.** The stores are frozen and the fingerprint is recorded. A
  deterministic baseline run twice gives the same `grade` for every `(prompt_id, rep)`.
- **A build between the lever and the score has its own noise.** When the change feeds a
  generated artefact that the eval then reads (a digest that writes observations, a consolidation
  that rewrites bullets, a re-embedded store), rebuild the baseline artefact three times unchanged
  and score each: that spread is the floor a round must clear, and reps over one build cannot see
  it.

## Step 1: Goal and scope

Ask, with the eval's own metrics listed:

1. **The goal.** Raise the headline; cut `bytes`, `ms` or `cost_usd` while the headline holds; or
   meet a keep rule that failed. Every other recorded metric becomes a guardrail that must stay
   inside noise. Record it in `_state.json` → `goal`.
2. **What may change.** Name the files and constants: a prompt constant, a ranking weight, a
   selection rule, a threshold, hook text. Name the test files that cover them too, by grepping
   `tests/` for each entry file's name: the tests spawn hooks, scripts and the CLI as children, so
   `crank-mem impact` lists none of those.
3. **What may not.** Start from this list and ask for more: behavior an ADR records as probed
   (re-probe before changing it), the invariants in `CLAUDE.md`, the sensitive-file filter, the
   gateway call shape, and the eval itself: the set, the runner, the grader and the keep rule,
   listed in `_state.json` → `harness_paths`.

A round that edits a harness path stops for the user's yes, with the diff shown: a changed eval
is a different eval, and every variant is re-graded under it before scores are compared again.

## Step 2: Stopping rule and plan

1. Time one full pass. For a model flow, take the cost from the baseline's `cost_usd` sum.
2. Ask when to check back: until plateau (the target gains less than the noise floor for 3 rounds
   running, or a guardrail leaves its band), every round, or after N rounds.
3. Draw the split and fix it for the whole loop. Over about 50 cases: train and test at random
   within each `tags[0]`, never by baseline score, ids recorded in `_state.json`. Under that, or
   for a metric that only exists across cases: no split, more reps for a model flow, and every
   score labelled **directional**. Check that the two baseline means agree within noise; redraw
   once if they do not.
4. Show the user the test half's noise floor beside the gain they want, and record the floor per
   metric in `_state.json` → `noise_floor`.

**Sign-off.** Present the plan and wait for a yes: a table of what will change and what will not,
the split and its floor, the stopping rule, the pass count and its time and cost, and whether each
round's diff waits for approval (`_state.json` → `approve_each_round`; recommend it when the round
edits text an agent reads at session start).

## Step 3: The loop

Start from a clean working tree: `git status --short` prints nothing. The index holds the best
state so far, so each round's diff and its undo are one command each.

Each round `N`:

1. **Analyze.** When the next change is already clear, write `vN/change.md` yourself. Otherwise
   spawn one fresh subagent, at the model tier used for planning and review, with: the paths of
   the previous round's train traces and nothing else under `traces/`; the train rows of `results.jsonl` and `trajectory/scores.tsv`;
   the files in scope; the off-limits list; the target metric, its direction, the guardrails and
   the noise floor. Ask it for the single behavior that costs the target most across train, how
   many cases show it and how much they lose, and one change that fixes that behavior at its
   root as a unified diff, with each cited trace quoted and named by path. Tell it to describe
   the failing behavior and never copy a case's own words into the source, and to say so when a
   full fix would still land inside the floor. Save its answer as `vN/change.md`, first line the
   one-line summary.
2. **Hold the wall.** You read scores, never test traces or test judge reasons, and you check
   rows through a script that prints ids, grades and timing. The analyzer is handed train files
   only, and is told to run no `crank-mem search`, `get` or `timeline` and to set aside any stored
   history its prompt arrives with: this project's memory digests earlier eval sessions, and a
   digest can quote a test case. A change proposed with knowledge of a test case voids the split.
3. **Apply.** With `approve_each_round` set, show the diff and its one-line reason and wait for a
   yes; a no is an undone round with the user's reason in `change.md`. Cut platitudes and restated
   defaults from the change. Edit the source files, run
   `git add -N <file>` for each file the round creates, then save
   `git diff -- <files in scope> > vN/change.patch`.
4. **Gate.** `bun run typecheck`, then the test files Step 1 named. Recompute the fingerprint
   and compare it with `_state.json` → `env`: a changed set, store, lockfile or `claude` version
   is a stop, answered by a new baseline or a no-change control run beside the candidate. For a
   model flow, run one case and compare its error and time against the baseline's. Print the
   runner's resolved scope and check it against the plan: a different case count is a stop.
5. **Run** the full set at the planned reps into `vN/`, in the background with a timeout that
   covers the pass. On exit, check that rows plus error lines equal cases × reps; a short count
   means the run was cut off, and the same command resumes it. A round whose `errors.jsonl`
   differs grossly from the baseline's is void: delete `vN/` and run it again whole.
6. **Decide.** Keep the round when the test mean moved the right way by more than
   `_state.json` → `noise_floor` and every guardrail stayed inside its floor or budget:
   `git add <files in scope>`. Otherwise undo it: `git restore <files in scope>`, and
   `git rm -f <file>` for each file the round created. Train up with test flat is an overfit and
   is undone. A regression is undone before the next round, never built on.
7. **Record.** Update `_state.json` (`current_round`, `best`). Rewrite `narrative.md`: the status
   table on top, then one paragraph on which variant leads and why, in terms of the changes.
   Rebuild the report when one is in use (`harness.md` § Report). Check the new row before
   reporting it: every metric present and plausible, moved the way the change predicts.

Status table, one row per round:

| round | change | test | train | guardrails | errors | kept |
|---|---|---|---|---|---|---|

One hypothesis per round, in one patch, kept or undone whole. Spend a round only on a change
whose full effect could clear the floor. A score that jumps further than the change explains is
a measurement bug until a hand check of the rows says otherwise; note it in `vN/summary.json` →
`suspicious`. Tie every kept gain to a behavior visible in train traces.

## Step 3.5: When it stalls

Three rounds inside the noise band: stop changing the source and spend one round sorting every
remaining train failure by cause, with a fresh subagent.

| Cause | Sign | Next move |
|---|---|---|
| The source lacks something | the flow never had the fact, rank signal or rule it needed | keep climbing |
| The grader disagrees | the output looks right and is marked wrong | fix the grader, re-grade every variant from stored outputs, compare the ranking before and after with the user |
| Plumbing | the case failed before a scored output | fix the runner; the case leaves the scored set until then |
| Structure | what it needed exists and was not reached; one stratum lags whatever is tried | reorganise rather than add |
| Noise | flips between identical runs match the round-to-round change | report the best so far; offer more cases or reps |

Write the counts to `vN/change.md`. Many small unrelated gaps, each under the floor, earn one
breadth round that fixes them together, recorded as such.

## Step 4: Finish

1. Leave the source at the best kept state. Run the gates: `bun run typecheck`,
   `bun run lint:health`, `bun run format:check`, `caffeinate -i bun run test`. A golden or test
   that the change legitimately moves is updated in the same commit.
2. Check the winner against `_state.json` → `keep`, the rule the decision rests on, and quote
   the keep line the runner printed. A proxy eval's winner is run once on the real flow first.
3. Rewrite `narrative.md` a last time: the status table, then **Recommended change**, **Versus
   baseline** (test at baseline and at the winner, each with its interval, and the paired delta),
   **Why trust this**, **What else was tried**.
4. Report to the user: the test delta with its interval; the per-round table; each applied change
   with its one-sentence reason, tagged `[REQUIRED]` or `[TUNE]`; how the failures split between
   plumbing, rejected calls and real misses; what to try next. A delta inside noise is reported as
   no gain with the advice to leave the source as it was, and
   `git restore --staged --worktree <files in scope>` puts it back.
5. Commit a kept winner with the measured delta in the message body. When the result settles
   whether a behavior ships, record it under the ADR protocol, and update the runner's line in
   `CLAUDE.md` if its baseline or keep rule changed.
6. Name the live reading that would confirm it after release, where one exists: a follow-through
   line from `bun scripts/graph-metrics.ts`, a count in `crank-mem stats`.

## Hard rules

- The set, the split, the grader and the keep rule change only with the user's yes, and every
  variant is re-graded after.
- Every number in the report is recomputable from the flow directory alone.
- State is written after every round, so a new session resumes from `_state.json` and the `vN/`
  directories.
