---
name: build-eval
description: Build an eval for one crank-mem flow (a labelled set under .crank/eval/, a runner in scripts/, a grader and a keep rule), or audit an existing one. Use when the user wants a number for a flow, wants to gate a change on a measurement, or asks whether an eval can be trusted. In this repo it replaces /claude-api build-eval.
---

# Build an eval

Build an eval the user would ship on: a set they have read, a grader they agree with, a runner
that calls the real flow, and a keep rule fixed before any score exists. An argument to this skill
is the user's answer to Step 0's first question.

Read [`harness.md`](harness.md) and [`audit.md`](audit.md) now. The first holds where each part
lives, the model door and the run layout; the second is the checklist every part must pass.

Three sign-offs are pauses: the inputs, the grading and keep rule, and the first full pass that
calls the model. At each, state what you propose and wait for a clear yes. After several rounds of
changes, restate the final version once before building on it. Everything else you decide and
report.

In chat, give outcomes: what you built, the number, the file to open. Case text and per-case
scores go in files under the flow directory.

## Step 0: Pin the flow

1. Ask which one flow needs a number first, and what decision the number will carry (ship a
   change, set a flag such as `SCOPE_INSTRUCTION_SHIPPED`, keep or drop a push). One flow per
   eval.
2. Find the entry point: the `src/` function, hook or CLI command whose output is the thing being
   judged. Read it far enough to name its inputs (a query, a hook payload, a transcript stretch, a
   store state) and its output (a ranked list, emitted context, a structured model answer).
3. Classify the flow as deterministic or model in the loop (`harness.md` § Two kinds of flow).
4. List what the flow reads that moves: stores, source files, transcripts, the clock. Each gets a
   frozen copy or a cutoff.
5. Search first: `crank-mem search "<flow> eval"`, the Commands list in `CLAUDE.md`, and
   `.crank/eval/`. A set, runner or keep rule that exists is reused or extended, not rebuilt.
   When one exists, run `audit.md` against it and report per its § 6 before deciding how much to
   keep.

Done when you can state in two sentences what one case is and what a pass means, and the user
agrees.

## Step 1: The set

Take cases from the first source that exists:

1. **Real sessions and stores.** The transcripts under `$CLAUDE_CONFIG_DIR/projects/`, the rows of
   `memory.db`, `usage.jsonl`, the git history (fix commits name their defects).
2. **Things that went wrong.** A bug the user remembers, a digest that lost a fact, a push that
   misled.
3. **Cases the user writes.** Five to ten, as a seed.
4. **Cases you write** from the code and stores. Get three real examples and one sentence on what
   makes a case hard first, then write variations of those. Tag each with its source.

Size the set against the decision, with `audit.md` § 5's arithmetic: show the user the noise floor
at the proposed size beside the gain they would ship on. A set that will be hillclimbed needs a
held-out half that still clears that floor. Give every case an `id`, a `tags` list whose first
entry is the stratum, and its label; record where each label came from.

Write the proposed set to `.crank/eval/<flow>-set.jsonl` and a review copy to
`.crank/eval/<flow>/inputs.md`: a table of id, tags and label, then each case in full inside a
fence longer than any run of backticks in its text. Run `audit.md` § 1 and put the counts at the
top of the review copy.

**Sign-off 1.** Ask the user to read `inputs.md`: are these the cases the flow meets, what is
missing, what does not matter? Fix and show again until the answer is yes.

## Step 2: The grader and the keep rule

1. Choose the cheapest grader that measures what the decision needs, in this order: a programmatic
   check (rank of the labelled id, exact label, bytes under budget, expected file in the output); a
   pairwise judge against frozen baseline outputs saved once under `baseline/ref/`; a rubric judge
   of checkable claims; the user's own grades on a small subset. `harness.md` § The model door
   holds what a judge is here.
2. Name every metric and what it means in `<flow>/metrics.md`. For labelled positives and
   negatives, report precision, recall and specificity apart from accuracy. Add the side metrics
   the flow answers to: `bytes` and `ms` for a hook, `cost_usd` and `latency_s` for a model call,
   the rejected and error counts always.
3. List the criteria you left out beside the ones you kept, with a line on why.
4. Write the keep rule: the metric, the mark it must reach or the drop it must stay inside, and
   every guardrail, each set outside the noise floor; a time or size guardrail is its fixed
   budget. Record `goal`, `keep` and `metrics` (headline first) in `_state.json`.
5. Grade five to ten pilot cases and write them to `<flow>/pilot.md`: input, output, grade, the
   grader's reason, the label. A pilot that calls the model is announced with its case count
   before it runs.

**Sign-off 2.** Ask: would you have graded any of these differently, and is the keep rule the one
you would act on? One "yes, differently" means the grader changes and a fresh batch is shown.

## Step 3: The runner

1. Write `scripts/<flow>-eval.ts` on `scripts/eval/runner.ts`, to `harness.md` § What a runner
   must do, with the set parsing and report of `scripts/scope-eval.ts`. A runner that exists gains
   `--out`; its printed lines stay as they are, since `CLAUDE.md`, the tests and stored memory
   quote them, and a figure the audit faults gets a second line beside it.
2. Write `tests/<flow>-eval.test.ts` test-first, black-box, against a temp project
   (`tests/scope-eval.test.ts`), with `fakeClaude` standing in for the model. Cover: a labelled
   set scores as computed by hand, a bad line and an unknown flag each exit 1, a rerun resumes
   without a duplicate row, a failed call lands in `errors.jsonl` and a rerun leaves it alone.
3. Freeze the inputs and record the fingerprint (`harness.md` § Inputs that hold still).
4. Run one case and read the row it wrote: every metric present, `model` and `cost_usd` on a model
   row, the trace file a list of turns. A field missing on one row is missing on all of them.
5. Run `audit.md` in full against what you built, the oracle and the null first, and report per
   its § 6.

**Sign-off 3, model flows only.** State the full pass from the pilot's own figures: `<n> cases ×
<r> reps, about <minutes> and $<cost>`. Run on a yes. A deterministic pass needs no consent.

## Step 4: Baseline and hand-over

1. Run the full set on the unmodified flow into `<flow>/baseline/`. For a deterministic flow run
   it twice and compare each `(prompt_id, rep)`'s `grade`.
2. Recompute the headline from `results.jsonl` by hand. A zero, a constant column or an empty
   field is a runner bug until shown otherwise.
3. Run the gates: `bun run typecheck`, `bun run lint:health`, `bun run format:check`,
   `caffeinate -i bun run test`.
4. Add the runner's line to `CLAUDE.md` → Commands in the form of its neighbours: the flags, the
   set's shape and path, the lines it prints, the keep rule.
5. Commit the runner, its test and the `CLAUDE.md` line. The set and the flow directory stay
   under `.crank/eval/`, out of git.
6. Report the baseline with its interval, the keep rule, the audit's open findings, and the paths
   of `inputs.md`, `pilot.md` and the flow directory. When the user wants to move the number, the
   next step is the `hillclimb` skill.

## Hard rules

- No full model-calling pass starts while a design question is open.
- A number is reported only with the count of error lines and rejected calls beside it.
- A case's text reaches git, an ADR or `CLAUDE.md` only as its id.
