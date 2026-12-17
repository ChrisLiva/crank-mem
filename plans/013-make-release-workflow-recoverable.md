# Plan 013: A stalled release can be finished from GitHub without deleting and re-pushing its tag

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report; do not improvise. When done, update the status row for this plan
> in `plans/README.md`, unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**: `git diff --stat f3a2e77..HEAD -- .github/workflows/release.yml docs/releasing.md`
> If either file changed since this plan was written, compare the
> "Current state" excerpts against the live files before proceeding. On a
> mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: dx
- **Planned at**: commit `f3a2e77`, 2026-12-16

## Why this matters

`.github/workflows/release.yml` publishes a crank-mem release. The only thing that starts it is pushing a `v*` tag. In about 3 of the last 8 releases the run needed a human to step in:

- **v0.18.0**: the tag push started no run at all for 10 minutes. The only way to start one was to delete the remote tag and push it again.
- **v0.19.0**: GitHub cancelled the macOS smoke job ("not acquired by Runner").
- **v0.20.1**: the same cancellation happened twice. Because `release` needs `smoke`, nothing was published until a rerun got a runner.

After this plan:

- Anyone can start the release for an existing tag from GitHub with `gh workflow run`. No tag deletion is needed.
- A run that hangs once it has a runner ends after a bounded time instead of GitHub's 6-hour default.
- `docs/releasing.md` says how to recover from each failure.

## Current state

- `.github/workflows/release.yml` is the whole release pipeline. Its four jobs:
  - `check` gates the tag and runs typecheck, format and lint.
  - `pack` builds the tarball.
  - `smoke` installs it on ubuntu and macOS.
  - `release` runs `gh release create`.
- `docs/releasing.md` is the human runbook. Step 6 covers only a red `check`.

The trigger is tag push only (`.github/workflows/release.yml:1-9`):

```yaml
# A `v*` tag push gates the tag, packs the release, smoke-installs it with
# install.sh on Linux and macOS, then publishes the GitHub Release.
name: release

on:
  push:
    tags: ["v*"]

permissions: {}
```

The tag name is read from `$GITHUB_REF_NAME` in three places. On a manually started (`workflow_dispatch`) run, `GITHUB_REF_NAME` is the *branch* the run was started from, not a tag, so each of the three must change.

`.github/workflows/release.yml:16-30` (check job):

```yaml
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0
        with:
          bun-version: 1.4.4
          no-cache: true
      - name: tag matches package.json
        run: |
          expected="v$(bun -p 'require("./package.json").version')"
          if [ "$GITHUB_REF_NAME" != "$expected" ]; then
            echo "tag $GITHUB_REF_NAME does not match package.json version ($expected)" >&2
            exit 1
          fi
```

`.github/workflows/release.yml:52-53` (pack job):

```yaml
      # The check job proved the tag is v + package.json's version.
      - run: printf '%s' "${GITHUB_REF_NAME#v}" > dashboard/dist/.crank-version
```

`.github/workflows/release.yml:111-124` (release job):

```yaml
  release:
    needs: [smoke]
    runs-on: ubuntu-latest
    permissions:
      contents: write
    steps:
      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2
        with:
          name: release
          path: out/
      - run: gh release create "$GITHUB_REF_NAME" --generate-notes out/crank-mem.tar.gz out/crank-mem.tar.gz.sha256 out/release.json out/install.sh
        env:
          GH_TOKEN: ${{ github.token }}
          GH_REPO: ${{ github.repository }}
```

Three jobs check out the repo with no `ref:`, at `.github/workflows/release.yml:17`, `:43` and `:71`. On a push run that checks out the tag. On a dispatch run it would check out the branch, which is wrong. The smoke job runs `bun tests/fixtures/release-server.ts` from its checkout (`:89`).

The smoke job has no `timeout-minutes` (`.github/workflows/release.yml:62-69`):

```yaml
  smoke:
    needs: pack
    strategy:
      matrix:
        os: [ubuntu-latest, macos-latest]
    runs-on: ${{ matrix.os }}
    permissions:
      contents: read
```

**Facts measured for this plan:**

- On the v0.21.2 run, each smoke job ran 18–32 s once it had a runner, so a 15-minute limit is generous.
- `timeout-minutes` counts from when the job starts on a runner, not from when it was queued. It therefore does **not** prevent the "not acquired by Runner" cancellation. It only bounds a job that hangs after it starts. The documented recovery for a cancellation is `gh run rerun <run-id> --failed`, which worked for v0.19.0 and v0.20.1.

**Conventions to keep:**

- Every action is pinned by full commit SHA with a version comment. Keep the existing pins; add no new action.
- The workflow sets `permissions: {}` and grants each job only what it needs. Keep that, and do not widen any job's permissions.
- Never interpolate `${{ inputs.* }}` directly inside a `run:` script, because that is a script-injection hole. Pass it through `env:` and use `"$TAG"` in shell.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Parse the workflow YAML | `bun -e 'const y = Bun.YAML.parse(await Bun.file(".github/workflows/release.yml").text()); console.log(Object.keys(y.on).join(","), Object.keys(y.jobs).join(","))'` | prints `push,workflow_dispatch check,pack,smoke,release` |
| Check no ref-name use remains | `grep -n 'GITHUB_REF_NAME' .github/workflows/release.yml` | no output (exit 1) |
| Check gh supports the flag used | `gh release create --help \| grep -c -- '--verify-tag'` | prints `2` (or any number ≥ 1) |
| Format check (markdown is excluded, YAML is not checked by oxfmt either) | `bun run format:check` | exit 0 |
| Lint gate | `bun run lint:health` | exit 0 (warnings are normal) |

`actionlint` is not installed on this machine (`which actionlint` prints nothing). If it is installed where you run, also run `actionlint .github/workflows/release.yml` and expect no output with exit 0.

## Scope

**In scope** (the only files you should modify):
- `.github/workflows/release.yml`
- `docs/releasing.md`

**Out of scope** (do NOT touch):
- `scripts/release.ts`: the local release command. It still pushes the tag, and that still triggers the workflow.
- `scripts/pack-release.ts`, `install.sh`, `tests/fixtures/release-server.ts`: the jobs call them unchanged.
- The `smoke` matrix. Keep both `ubuntu-latest` and `macos-latest`, and keep `release` needing all of `smoke`. Making the macOS leg optional is a policy decision the maintainer has not made. See Maintenance notes.
- Action versions and SHAs. Do not bump any.

## Git workflow

- Branch: `advisor/013-release-workflow-recoverable`
- Conventional Commits that explain why. Examples from this repo's log: `fix(hooks): deliver the subagent brief on the subagent's first tool call`, `docs(adr): record session text search as ADR 0028`. Use `ci:` for the workflow and `docs:` for the runbook, e.g. `ci(release): let a release run be started by hand for an existing tag`.
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: Add the manual trigger and one tag variable

In `.github/workflows/release.yml`:

1. Replace the header comment (lines 1-2) with:

   ```yaml
   # A `v*` tag push, or a manual run naming an existing tag, gates the tag, packs the
   # release, smoke-installs it with install.sh on Linux and macOS, then publishes the
   # GitHub Release.
   ```

2. Replace the `on:` block and add a workflow-level `env:` and `concurrency:` directly after `permissions: {}`, so the top of the file reads:

   ```yaml
   on:
     push:
       tags: ["v*"]
     workflow_dispatch:
       inputs:
         tag:
           description: "An existing release tag to build and publish, such as v0.21.3"
           required: true
           type: string

   permissions: {}

   # The tag this run releases: the pushed tag, or the tag a manual run names.
   env:
     TAG: ${{ inputs.tag || github.ref_name }}

   concurrency:
     group: release-${{ inputs.tag || github.ref_name }}
     cancel-in-progress: false
   ```

   `concurrency` keeps a manual run and a late push run for the same tag from publishing at once. The second one queues.

**Verify**: run the YAML parse command from the table. It prints `push,workflow_dispatch check,pack,smoke,release`.

### Step 2: Make every job use `$TAG` and check out the tag

1. **`check` job.** Make this the first step, before checkout. A bad manual input then fails with a clear message:

   ```yaml
         - name: tag is a version tag
           run: |
             case "$TAG" in
               v[0-9]*.[0-9]*.[0-9]*) ;;
               *) echo "tag $TAG is not v<major>.<minor>.<patch>" >&2; exit 1 ;;
             esac
   ```

   Add `ref: refs/tags/${{ env.TAG }}` under the checkout step's existing `with:` (next to `persist-credentials: false`). In the "tag matches package.json" step, replace both `$GITHUB_REF_NAME` with `$TAG`.

2. **`pack` job.** Add the same `ref: refs/tags/${{ env.TAG }}` to its checkout. Change line 53 to:

   ```yaml
         - run: printf '%s' "${TAG#v}" > dashboard/dist/.crank-version
   ```

   Keep the comment line above it.

3. **`smoke` job.** Add the same `ref:` to its checkout. Add `timeout-minutes: 15` at job level, directly under `runs-on: ${{ matrix.os }}`.

4. **`release` job.** Change the publish line to:

   ```yaml
         - run: gh release create "$TAG" --verify-tag --generate-notes out/crank-mem.tar.gz out/crank-mem.tar.gz.sha256 out/release.json out/install.sh
   ```

   `--verify-tag` stops `gh` from creating a new tag when a manual run names one that does not exist.

**Verify**:
- `grep -n 'GITHUB_REF_NAME' .github/workflows/release.yml` prints nothing.
- `grep -c 'ref: refs/tags/\${{ env.TAG }}' .github/workflows/release.yml` prints `3`.
- `grep -c 'timeout-minutes: 15' .github/workflows/release.yml` prints `1`.
- `grep -c '\${{ inputs' .github/workflows/release.yml` prints `2`: only the `env:` and `concurrency:` lines, never inside a `run:` script.
- The YAML parse command still prints `push,workflow_dispatch check,pack,smoke,release`.
- `grep -c '^permissions: {}' .github/workflows/release.yml` prints `1`.

### Step 3: Document recovery in `docs/releasing.md`

1. Change the first sentence of `docs/releasing.md` (line 3). Instead of "A `v*` tag push runs …", it should say that a `v*` tag push, or a manual run naming an existing tag, runs the workflow.

2. After step 6, add a section headed `## When the release run stalls` with these three cases, written as plain steps in the doc's voice (active, concrete):
   - **No run appeared within a few minutes of the tag push.** Start one by hand: `gh workflow run release.yml --ref main -f tag=v<version>`. Use `--ref main`, because the run uses the workflow file from that ref, and a tag cut before this change has no manual trigger in its own copy. Do not delete and re-push the tag.
   - **A smoke job was cancelled with "not acquired by Runner", or timed out.** Rerun only the failed jobs: `gh run rerun <run-id> --failed`. Find the id with `gh run list --workflow release.yml --limit 5`. `release` stays unpublished until every smoke leg passes.
   - **A manual run for a tag that is already published** fails at `gh release create` because the release exists. That is expected. Nothing needs undoing.

**Verify**:
- `grep -c 'gh workflow run release.yml --ref main -f tag=' docs/releasing.md` prints `1`.
- `grep -c 'gh run rerun' docs/releasing.md` prints at least `1`.

### Step 4: Run the gates

**Verify**:
- `bun run format:check` exits 0.
- `bun run lint:health` exits 0.
- `git status --short` lists only `.github/workflows/release.yml` and `docs/releasing.md`.

Commit, for example `ci(release): let a release run be started by hand for an existing tag`.

## Test plan

This workflow cannot be run locally, so no new automated tests are added.

- Static checks: the Step 2 and Step 4 commands.
- Live check, which the maintainer does on the next release, not you. After the next `bun run release`, confirm the push run still passes end to end. Then optionally run `gh workflow run release.yml --ref main -f tag=<that tag>`. It should pass `check`, `pack` and `smoke`, and fail only at `gh release create` with "already exists". Say in your report that this live check is still owed.

## Done criteria

- [ ] `bun -e '…Bun.YAML.parse…'` (table) prints `push,workflow_dispatch check,pack,smoke,release`
- [ ] `grep -n 'GITHUB_REF_NAME' .github/workflows/release.yml` prints nothing
- [ ] `grep -c 'ref: refs/tags/\${{ env.TAG }}' .github/workflows/release.yml` prints `3`
- [ ] `grep -c 'timeout-minutes: 15' .github/workflows/release.yml` prints `1`
- [ ] `grep -c -- '--verify-tag' .github/workflows/release.yml` prints `1`
- [ ] Every `uses:` line still ends in the same 40-character SHA as at `f3a2e77`. To check, `git diff f3a2e77 -- .github/workflows/release.yml | grep '^[-+].*uses:'` prints nothing.
- [ ] `grep -c 'gh workflow run release.yml --ref main -f tag=' docs/releasing.md` prints `1`
- [ ] `bun run format:check` and `bun run lint:health` exit 0
- [ ] `git status --short` shows only the two in-scope files
- [ ] `plans/README.md` status row updated, noting the live check is owed on the next release

## STOP conditions

Stop and report back, without improvising, if:

- The drift check shows `release.yml` changed and its jobs or `$GITHUB_REF_NAME` uses differ from the excerpts above.
- `Bun.YAML` is not available in the installed bun. Report it, and do not add a YAML dependency.
- You find yourself wanting to change a job's `permissions`, an action SHA, or the `smoke` matrix.
- `gh release create --help` does not list `--verify-tag`. Report it, and do not swap in another flag.

## Maintenance notes

- **Open decision, deliberately left out.** The macOS smoke leg stays required, so a long macOS runner shortage still blocks publishing until a rerun succeeds. The alternative is to let `release` run when only the macOS leg was *cancelled* (not failed), using `if: always()` plus a check of `needs.smoke.result` per leg. That trades the macOS install guarantee for availability. Decide it on purpose if the cancellations continue.
- `timeout-minutes` does not cover queue time. If a hung smoke run ever needs more than 15 minutes legitimately (for example a slower model download in `self-install`), raise the limit rather than removing it.
- A reviewer should check three things:
  - No `${{ inputs.* }}` appears inside a `run:` script.
  - The three checkouts use `refs/tags/…`, not a bare name that could match a branch.
  - `concurrency` uses `cancel-in-progress: false`, so a queued run never cancels one already publishing.
