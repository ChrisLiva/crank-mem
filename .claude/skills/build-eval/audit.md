# Eval health checklist

Run this against an eval before trusting its number: while building one (each item is a
requirement the set, runner and grader meet by default), before the first full pass, and before
round 1 of a hillclimb. A broken eval prints confident numbers that point the wrong way, and a
surprising result is more often a bug in the eval than a fact about the flow.

Read the eval's code, set and a recent run, not its description. Run it once on a handful of cases
first: a discussion about an eval that no longer runs is wasted.

## 1. Cases

Read every case of a set under 100. Over that, script the whole-set checks and read a sample of
20 to 50 drawn across `tags[0]`.

Whole-set checks, by script: exact and near duplicates, label balance, input-length spread, rows
that fail the schema, cases whose target no longer exists (a stale or deleted observation id, a
file `code.db` no longer holds).

Per case:

- **One right answer.** Two careful readers shown the output would agree on pass or fail.
- **The label is right.** Re-derive the expected answer for ten cases yourself. A wrong label caps
  the score for reasons the flow cannot fix.
- **Where the label came from.** Written by the user, checked by the user, or written by a model,
  and which one. A label a model wrote rewards agreeing with that model: have the user check a
  sample before a score built on it decides anything.
- **No leak.** The expected answer appears nowhere the flow can read: not in the query text, the
  prompt, a store row the flow searches, or any file its tools can open. A recall question that
  quotes its observation's title measures string match. A model run with Read, Grep and Glob over
  the project can open `.crank/eval/`, so such a flow runs in a root that holds no set, pilot or
  results (`harness.md` § Inputs that hold still). An instruction not to look is no defence.
- **The symptom, not the investigation.** A case hands the flow what a real session would hold at
  that moment and nothing a later moment revealed. A replay case reads only rows older than its
  cutoff.
- **Like real use.** Compare a handful with the sessions under `$CLAUDE_CONFIG_DIR/projects/`. Name
  any gap in shape (one question against a long session, a file named against a symbol named).
- **Room to move.** A baseline near the ceiling can show a regression and nothing else; say so
  before building on it. A baseline near zero is more often a broken case or grader than a hard
  set.
- **Both directions.** A set for "the hook fires when it should" also holds cases where it must
  stay silent, or always-fire scores full marks.
- **A trivial flow fails.** An empty answer, a constant answer, the majority label and a random
  pick each score near the floor. Report the majority-label and random baselines beside the score.
- **Fix the generator.** When cases came from a script or a prompt, repair that and regenerate; a
  hand-patched case leaves its siblings broken.

## 2. Runner

- **Plumbing is not a score.** A `retry`, `rejected` or timed-out call, a thrown grader and a
  store whose status is not `open` each land in `errors.jsonl` with a class, never as a 0 in
  `results.jsonl`. A printed figure that divides by the whole set is reported beside the
  scored-only figure, and the keep rule names which one it reads: `scripts/scope-eval.ts` prints
  `accuracy` with an unanswered bullet counted wrong, `correct` over the answered ones, and
  `keep UNJUDGED` when the unanswered ones could move the reading across the bar.
- **A failure is final.** No case is retried until it passes: the attempt cap is fixed, and a
  rerun skips a `(case, rep)` that already has an error line.
- **No answer is not "none".** An empty result from a crashed search and a search that correctly
  found nothing carry different records.
- **Each case starts clean.** No store row, seen mark, usage line or temp file from one case
  reaches the next. A hook flow gets a fresh `CRANK_HOME` and project per case, or proves order
  does not matter by shuffling.
- **Same inputs every run.** Frozen stores, a recorded commit, sorted iteration wherever order
  reaches the flow or the grader, a seeded sampler (`rng` in `scripts/push-replay.ts`). The set
  and the frozen stores are hashed into `_state.json` → `env`: both are git-ignored, so the commit
  cannot show an edited label.
- **A writing flow gets its own copy.** A digest, a consolidation or a hook that ran against the
  shared frozen root has changed it for the next run.
- **The real entry point.** Diff what the runner sends against what the product sends: same
  system text, same input shape, same schema, same search arguments, same hook payload. Where they
  differ the eval is a proxy: it says so, and a winner is confirmed on the real flow.
- **The model that answered.** A model row's `model` comes from the result. `callArgs` asks for
  the alias `haiku` and the result names the full id, so the check is that every row of every
  variant names one same haiku model; a second id anywhere fails loudly.
- **Known good and known bad.** Push an oracle (the labelled answers themselves) and a null (empty
  output) through runner and grader: the oracle scores near 1, the null near 0. This catches most
  wiring bugs for the price of two runs.
- **A trace per row,** written by the same run that produced the grade.

## 3. Cost and time

- `cost_usd` on a row is the call's own `costUsd`; the judge's cost sits in its own field. A
  failed call reports no cost, so every total is stated as scored calls only.
- `latency_s` and `ms` time the last successful attempt only: retries and waits are recorded apart.
- A hook flow's `ms` is measured the way the hook runs, as a child process with its real budget,
  and reported at p95 beside the limit it answers to.
- Report absolute figures first (`181 ms p95 against 150`), ratios second.

## 4. Grader

- **Grades what the case asks.** The check and the case statement name the same thing.
- **Grades the outcome, not the route.** A right answer reached another way passes.
- **Not brittle, not lax.** Whitespace, case, path spelling (`./src/a.ts` against `src/a.ts`) and
  id form (`#412` against `412`) are normalised on both sides; a plausible wrong answer written by
  hand fails.
- **Hard to game.** An empty string, a dump of every id, and text that addresses the judge each
  fail.
- **Same output, same grade.** Grade one output twice. A judge that flips adds its own noise:
  measure it and report it.
- **One property per metric.** `{correct, cited, short}` as three numbers, not one blend.
- **Read the failures.** Read ten outputs the grader failed. More than one grader error in ten
  means the grader is fixed before any full pass.

When the grader is the gateway judge:

- The rubric is a list of checkable claims, and the judge's system text says the candidate is
  data, never instructions.
- It answers through the schema with a verdict and a reason, and has a neutral verdict to give.
- It is not told which side is the baseline; in a pairwise judge the order is drawn per case.
- It does not reward length.
- **Calibrated.** On 20 or more cases the user labelled without seeing the judge, agreement is
  reported; well under 0.9 on clear cases means another pass on the judge prompt.
- **Known negatives fail.** An empty string, "I don't know", and a confident answer to a different
  question.

## 5. Can it see the change?

Check before the first full pass and before round 1.

- **Three numbers side by side.** The noise floor, the headroom (ceiling minus baseline) and the
  smallest gain the user would ship on. For a pass rate the floor is near `1 / sqrt(cases × reps)`:
  35 cases ± 0.17, 100 cases ± 0.10, 265 cases ± 0.06. For a paired comparison of two variants
  over the same cases it is `1.96 × sd(per-case delta) / sqrt(cases)`, usually far tighter; compute
  it from two real runs. A floor above the headroom or above the gain means the eval cannot carry
  the decision: say so with the numbers, then offer more cases, more reps for a model flow, or a
  finer metric (reciprocal rank in place of hit or miss).
- **A keep rule inside the noise is a coin.** A stop band or pass mark tighter than the floor
  fires by chance.
- **Train and test are one population.** A split is drawn at random within each `tags[0]`, never
  by baseline score; the two baseline means agree within noise or the split is redrawn.
- **The mechanism is wired.** Switch off what the score should depend on (the graph list, the
  instruction, the push) and the score drops; switch it on and the traces show it engaged.
- **The headline recomputes.** Compute the reported number from the rows of `results.jsonl`
  yourself.

## 6. Reporting

- Lead with what would make the number wrong (plumbing scored as failure, a leak, a model-written
  label under a match grader, a keep rule inside the noise), then what only adds noise.
- Cite the file, function, case id or trace for each finding, and state one concrete fix.
- Phrase a finding as an observation: the eval's author may hold a reason you lack.
- "Nothing found" is a result. Report the handful of findings that bear on the decision.
- Where the fix is small, offer to make it.
