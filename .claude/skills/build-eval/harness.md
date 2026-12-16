# Eval harness in this repo

Shared reference for the `build-eval` and `hillclimb` skills: where an eval's parts live, how a
runner reaches the model, how inputs stay still between runs, and the on-disk shape of a run.

An eval here is four parts: a labelled **set**, a **runner** that calls the real entry point, a
**grader**, and a **keep rule** written down before any score exists. One flow per eval.

## Where the parts live

| Part | Place | Why |
|---|---|---|
| Runner | `scripts/<flow>-eval.ts`, committed, with its line in `CLAUDE.md` → Commands and a black-box test in `tests/<flow>-eval.test.ts` | `knip.json` reads `scripts/*.ts` as entries; `tests/scope-eval.test.ts` is the pattern for a model flow, `tests/recall-eval.test.ts` for a deterministic one |
| Shared runner | `scripts/eval/runner.ts` | flags, the pass with its rows, error lines, traces and resume, the model call, the closing lines: a new runner supplies its set reader, one function that grades a case, and its report |
| Set | `.crank/eval/<flow>-set.jsonl`, one JSON object per line | `.crank/` is git-ignored and the repo is public: sets quote this project's memory and session text |
| Runs | the flow directory `.crank/eval/<flow>/` | same reason; layout below |
| Text that quotes cases, transcripts or judge samples | under `.crank/eval/`, or outside the project | commit messages, ADRs and `CLAUDE.md` carry numbers and case ids, never case text |

A linked worktree or an older checkout has no `.crank/eval/`: pass the set and the flow directory
by absolute path. Write each command out in full: zsh passes an unquoted variable holding
`--set <file>` as one argument, the flag goes unread and the default set runs.

A runner writes only under its `--out` directory. With no `--out` it prints its report lines and
writes nothing, as the existing scripts do.

## The model door

Every model call an eval makes, for the flow under test, a judge or a per-case auditor, goes
through `src/daemon/gateway.ts` → `askClaude` (ADR 0008): `claude -p` on the user's claude.ai
login, `haiku` at `low` effort, output checked against a JSON schema. There is no API key and no
SDK in this repo. What follows from that:

- **Temp home.** A `stopped` result writes the stop state, which halts the user's digests.
  `withTempHome` points `CRANK_HOME` at a temp dir for the run and removes it. A temp home is
  empty: no `models/` (vector search falls back to keyword), no `projects.json` (linked projects
  and contract peers vanish), no `preferences.db`, no seen marks. List what the flow reads from
  the home and link or copy each into the temp home.
- **Result kinds.** `askModel` is the one call a runner makes. `ok` becomes a graded row. `retry`
  is a serving failure: it tries again after a jittered wait, three attempts in all. `rejected` is
  the model giving no schema-valid output. `stopped` ends the run with exit 1: the login is gone
  and every later call would fail.
- **A failure is final.** A `(case, rep)` whose three attempts all came back `retry`, or whose call
  came back `rejected`, gets one `errors.jsonl` line and is never tried again: a rerun skips it as
  it skips a scored row. A case that would pass only on a later try stays a failure. The grading
  sign-off decides whether a rejected call of the flow under test also counts against its score;
  `scripts/scope-eval.ts` prints both readings and judges `keep` on the bounds between them.
- **A case deadline.** `runCases` hands each case its deadline and `askModel` holds every attempt
  to it: no attempt starts or runs past it, and a case out of time gets a `timeout` line. A case
  function that calls no model bounds its own work, a spawned hook by its spawn timeout.
- **What a call reports.** `model` and `costUsd` on `ok`, nothing on a failure, and no token
  counts. Each row records both from the result, never from a constant, and every cost total says
  it leaves failed calls out. `costUsd` is what `claude -p` reports; on a subscription login it is
  a measure of use, not a bill.
- **Model and effort are production code.** `callArgs` fixes them, so a flow varies them only when
  the user puts `gateway.ts` in scope.
- **The judge shares the door.** A gateway judge is `haiku`, the same model as the digest,
  consolidation and scope calls it would grade. Prefer a programmatic grader. Where judgment is
  needed, calibrate the gateway judge against labels the user checked (`audit.md` § 4), or for a
  small set have the session's agent or a subagent grade from the rubric into
  `<flow>/<variant>/grades.jsonl`, with a reason per grade.
- **Pace.** `runCases` runs calls in turn, every case's first rep before any second. Where a pass
  is too slow, add a pool to it bounded at 4 and treat a rise in `retry` results as the limit.

## Inputs that hold still

The live stores move while you work: digests are on in this repo and the graph job re-parses every
edited file, so two runs over `.crank/memory.db` and `.crank/code.db` differ for reasons the change
did not cause.

- **Freeze what the flow reads.** Copy each store once into `<flow>/_frozen/.crank/` with
  `sqlite3 <store> ".backup <copy>"` (a plain `cp` of a WAL store can miss its log) and copy
  `.crank/config.json` beside them. A change that raises a schema version migrates the frozen copy
  through the same `migrateStore` call for baseline and variant.
- **A flow that only reads** takes `--root <flow>/_frozen` on every run (`scripts/recall-eval.ts`
  does: it gave identical lines twice over one frozen root).
- **A flow that writes** (a digest, a consolidation, any hook: each appends rows, usage lines or
  code facts, and a write-open runs the daily pass) gets a fresh copy of the frozen root per run,
  or per case when cases must not see each other.
- **A flow whose model reads project files** (consolidation, through Read, Grep and Glob over its
  cwd) needs the source frozen too, in a root that holds no `.crank/eval/`: make `_frozen` a
  detached `git worktree` of the recorded commit and put the store copies in its `.crank/`. The
  source under test stays the working tree; `_frozen` is the project the flow is pointed at.
- **A replay of past sessions** passes a `beforeMs` cutoff so each case sees only rows created
  before its moment (`scripts/push-replay.ts`).
- **Fingerprint the environment** in `_state.json` → `env`: the repo commit, `claude --version`,
  and the sha256 of `bun.lock`, of the set file and of each frozen store. The set and the stores
  are git-ignored, so only their hashes show an edit. A fingerprint that differs from the
  baseline's means a new baseline, or a no-change control run beside the candidate.
- **Check the mode.** A retrieval reading counts only when the run prints `mode hybrid`.

## Two kinds of flow

| | Deterministic (ranking, graph, replay scoring) | Model in the loop (prompt, consolidation, judge) |
|---|---|---|
| Reps | 1; prove it by running the baseline twice and comparing each `(prompt_id, rep)`'s `grade` | 2 or more; `askClaude` takes no seed |
| Noise | sampling over cases only | sampling over cases plus run-to-run |
| Cost | none; a pass needs no consent | the pilot's `costUsd` and wall clock, scaled; consent first |
| Trace | the query and the ranked output with scores | system, input, structured output, judge reasoning |

Timing fields (`ms`, `latency_s`) and row order differ between two identical runs; only `grade`
is compared.

## The flow directory

```
.crank/eval/<flow>/
  _state.json            split, goal, keep rule, noise floor, env fingerprint, harness paths
  metrics.md             what each metric means, in plain words
  narrative.md           status table, then the story so far (hillclimb)
  _frozen/               the frozen project root
  baseline/              the unmodified flow
    results.jsonl        one line per scored (case, rep), appended as each finishes
    errors.jsonl         one line per failed (case, rep); never a results row
    traces/<id>_rep<k>.json
  v1/, v2/, …            one per round, plus change.md and change.patch
  trajectory/scores.tsv  written by the report builder
```

A variant directory is named `baseline` or `v<N>` and nothing else: the report builder skips any
other name, and warns unless the name starts with `_`.

**`results.jsonl` row**

```json
{"prompt_id": "q17", "rep": 0, "prompt": "the full case input", "tags": ["graph", "hard"],
 "grade": {"rr": 0.5, "hit10": 1}, "explanation": {"quality": "judge reason"},
 "model": "claude-haiku-5-5", "cost_usd": 0.0004, "latency_s": 2.1, "meta": {"expected": 412}}
```

- `prompt_id` is the id the split in `_state.json` names. `tags[0]` is the grouping key and the
  stratum of the split.
- `grade` is always the `{metric: number}` form, with every declared metric on every row. A
  baseline row of a pairwise metric carries the neutral value, `0.5`.
- A deterministic row has no `model` and no `cost_usd`. Hook flows add `bytes` and `ms`, the two
  budgets every hook answers to.
- A run is complete when rows plus error lines equal cases × reps. A `(case, rep)` in either file
  is skipped on a rerun, so a stopped run resumes with the same command.

**`errors.jsonl` line**: `{"prompt_id", "rep", "failure_class": "serving" | "rejected" | "timeout" | "harness", "detail", "attempts"}`.
The report counts these lines beside the mean and never in it; its count is of cases, not
attempts.

**`traces/<id>_rep<k>.json`**: a JSON list of `{role, content, name?}` turns, `role` one of
`system`, `user`, `assistant`, `tool_call`, `tool_result`. The trace and the grade of a row come
from the same run.

**`_state.json`**

```json
{"reps": 1, "current_round": 0, "best": {"round": 0, "test_score": 0.59},
 "goal": {"target": "rr", "direction": "higher", "hold": ["hit10"]},
 "keep": {"rr_min": 0.62, "hit10_max_drop": 0.03, "ms_p95_max": 150},
 "noise_floor": {"rr": 0.03, "hit10": 0.05},
 "train_ids": ["q1"], "test_ids": ["q2"],
 "harness_paths": ["scripts/<flow>-eval.ts"],
 "env": {"commit": "…", "claude": "…", "bun_lock": "…", "set": "…", "stores": {"memory.db": "…"}},
 "metrics": [{"id": "rr", "kind": "float", "scale": 1, "label": "Recip. rank"},
             {"id": "hit10", "kind": "float", "scale": 1, "label": "Hit@10"}]}
```

- `keep` is the rule the decision rests on. `noise_floor` is the measured floor per metric
  (`audit.md` § 5); a hillclimb round is kept or undone against it.
- A time or size metric is held to its fixed budget (`ms_p95_max`), not to a drop from baseline.
- `metrics` is always written, headline first. The report's headline is the first metric of kind
  `binary`, else the first listed, and with no `metrics` it infers them and a 0/1 metric takes the
  headline. To headline a float metric, declare every metric `float`.

## What a runner must do

`scripts/eval/runner.ts` does the shared part; `scripts/scope-eval.ts` is the runner to copy.

- Read flags through `evalFlags`: `--set`, `--root`, `--out <flow>/<variant>` and, for a model
  flow, `--reps` and `--deadline`. It exits 1 with the usage line on a flag it does not know, a
  flag without its value or a bare argument, where `parseArgs` alone reads a misspelt flag as a
  boolean and the run goes ahead on defaults. Numbers go through `wholeFlag`.
- Hand `runCases` the cases (`id`, `prompt`, `tags`) and one function that runs a case and returns
  its grade, or the failure `askModel` returned. `runCases` prints the resolved scope
  (`<n> cases × <r> reps`), skips what `--out` already holds, appends each row or error line as
  the case finishes, writes the trace, and refuses an `--out` whose rows belong to another set.
- Call the real entry point inside that function: import the `src/` function the product calls
  (`memory.search`, `push-select.ts`), or spawn the hook or CLI as a child with an agent payload,
  as the tests do.
- Name a proxy as one. A runner that builds its own call around a production constant measures a
  stand-in for the flow: `scripts/scope-eval.ts` sends `SCOPE_INSTRUCTION` with one bullet under a
  system text of its own, where the digest sends it inside its prompt with a transcript. State the
  gap in the script's header and in `metrics.md`, and confirm a winner once on the real flow
  before it ships.
- End with `closingLines`: the headline's mean over cases with its 95% interval, and the count of
  error lines by class.
- Hold the keep rule as named constants when the rule outlives the round (`KEEP` in
  `scripts/scope-eval.ts` and `scripts/push-replay.ts`), and print `keep PASS` or `keep FAIL` from
  it. A run that cannot decide the rule prints neither: `keep UNJUDGED`.
- Exit 1 with one stderr line on a set that does not parse or is too small to carry the decision.

## Report

`narrative.md` and the status table are the record. For a sortable per-case page, the `claude-api`
skill ships a dependency-free builder that reads the flow directory as laid out above. Run it from
the repo root, where the file lies:

```bash
B=$(ls -t /tmp/claude-$(id -u)/bundled-skills/*/*/claude-api/shared/evals/report/build-report-lite.mjs | head -1)
bun "$B" .crank/eval/<flow>/
```

It writes `report.html` and `trajectory/scores.tsv` into the flow directory. When the `ls` finds
nothing, invoke the `claude-api` skill once, which extracts it. Run no copy of the builder found
anywhere else, and run it only after the runner has exited. Build no HTML page by hand: case text
is untrusted and the builder escapes it.
