# Plan 014: Every failure branch of `self-update` and the release check has a black-box test

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report; do not improvise. When done, update the status row for this plan
> in `plans/README.md`, unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**: `git diff --stat f3a2e77..HEAD -- tests/self-update.test.ts src/cli/self-update.ts src/cli/tool-install.ts src/cli/updates.ts`
> Only the test file is in scope to modify. The three source files are listed so you notice if the code under test changed. If any of the four changed since this plan was written, compare the "Current state" excerpts against the live code before proceeding. On a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: LOW (tests only; no production code changes)
- **Depends on**: none
- **Category**: tests
- **Planned at**: commit `f3a2e77`, 2026-12-16

## Why this matters

`crank-mem self-update` replaces the running installed copy and repoints `~/.crank/current`. With auto-update on, the daemon also runs it with no one watching. Its happy paths are well tested, but almost none of its failure branches are. Only these two are covered today: a checksum mismatch, and the release server being down for `--check`.

A regression in any other branch could leave a user with a broken `current`, a half-installed version, or a silent failure. No test would catch it. This plan adds one black-box test per branch: run the installed CLI, assert exit status, the stderr line, and that `current` is where it should be. It also pins two behaviours that look questionable, so a maintainer can decide on them later. This plan does not change those behaviours.

## Current state

### Code under test (read-only for this plan)

`src/cli/tool-install.ts:147-151` downloads a file:

```ts
async function download(url: string): Promise<Buffer> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`could not download ${url} (HTTP ${res.status})`);
  return Buffer.from(await res.arrayBuffer());
}
```

`src/cli/tool-install.ts:186-205` is the second half of `fetchRelease`. A checksum mismatch returns earlier, at lines 175-180, and is already tested.

```ts
    const untar = spawnSync("tar", ["-xzf", file, "-C", release], { encoding: "utf-8" });
    if (untar.status !== 0) {
      return {
        ok: false,
        detail: `could not extract ${TARBALL} (${untar.stderr.trim() || "tar failed"})`,
      };
    }
    const version = releaseVersion(release);
    if (version === null)
      return { ok: false, detail: "the release's package.json names no usable version" };
    const dir = path.join(versionsDir(), version);
    if (!fs.existsSync(dir)) fs.renameSync(release, dir);
    return { ok: true, version, dir };
  } catch (err) {
    return { ok: false, detail: errorMessage(err) };
  } finally {
    if (incoming !== null) fs.rmSync(incoming, { recursive: true, force: true });
  }
}
```

`releaseVersion` (`src/cli/tool-install.ts:153-157`) accepts only a version matching `VERSION_NAME = /^[0-9A-Za-z][0-9A-Za-z.+-]*$/` (line 27). This is the guard that keeps a version like `../x` out of `versions/`.

`src/cli/tool-install.ts:94-115`, `activate` and `makeCurrent`:

```ts
/** Points `<crank home>/current` at `versions/<version>`; the rename means a reader never finds it missing. */
function activate(version: string): void {
  const link = path.join(crankHome(), CURRENT_LINK);
  const tmp = `${link}.${process.pid}.tmp`;
  fs.rmSync(tmp, { force: true });
  fs.symlinkSync(path.join(VERSIONS_DIR, version), tmp);
  fs.renameSync(tmp, link);
}

/** Points `current` at `version` and says so, naming the version it replaced when given; false, after printing why, when it cannot. */
export function makeCurrent(version: string, was?: string): boolean {
  try {
    activate(version);
  } catch (err) {
    console.error(
      `crank-mem: could not make ${version} the current version (${errorMessage(err)})`,
    );
    return false;
  }
```

`src/cli/self-update.ts:112-139`, `update`:

```ts
async function update(tag: string | null): Promise<number> {
  const fetched = await fetchRelease(tag);
  if (!fetched.ok) {
    console.error(`crank-mem: could not update (${fetched.detail})`);
    return 1;
  }
  const { version, dir } = fetched;
  if (version === cliVersion()) {
    console.log(`crank-mem: already at ${version}`);
    return 0;
  }
  if (newer(cliVersion(), version) && refuseOlder(version, dir)) return 1;
  const prepared = prepareVersion(dir);
  if (!prepared.ok) {
    console.error(`crank-mem: could not install ${version} (${prepared.detail})`);
    return 1;
  }
  if (!makeCurrent(version, cliVersion())) return 1;
  await recheckIfBehind(version);
  try {
    for (const removed of pruneVersions([version, cliVersion()])) {
      console.log(`crank-mem: removed ${removed}`);
    }
  } catch (err) {
    console.error(`crank-mem: could not remove old versions (${errorMessage(err)})`);
  }
  return repairFromCurrent();
}
```

`src/cli/self-update.ts:24-31`, `repairFromCurrent`. Its exit status becomes `self-update`'s exit status:

```ts
/** Runs `upgrade --all` through the `current` link, so the repair runs the version just activated. */
function repairFromCurrent(): number {
  const result = spawnSync(currentLauncher(), ["upgrade", "--all"], {
    stdio: "inherit",
    env: process.env,
  });
  return result.status ?? 1;
}
```

`src/cli/updates.ts:55-70`, `checkNow`. `self-update --check` calls it with the 10 s default, and on any error prints `crank-mem: could not check for a release (<error>)` (`src/cli/self-update.ts:159-164`):

```ts
/** Fetches the latest release's `release.json` and records it, or records why it could not. */
export async function checkNow(timeoutMs = 10_000): Promise<UpdateState> {
  const url = `${releaseBase()}/latest/download/release.json`;
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": `crank-mem/${cliVersion()}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const latest = asRelease(await res.json());
    if (latest === null) throw new Error("names no release");
    return writeUpdateState({ latest, checkedAtMs: Date.now(), error: null });
  } catch (err) {
    return writeUpdateState({ checkedAtMs: Date.now(), error: `${url}: ${errorMessage(err)}` });
  }
}
```

A project whose `.crank/config.local.json` does not parse fails its repair. `src/hooks/lib/config.ts:216-221` produces the message `<file> does not parse as a JSON object; fix or delete it`, and `src/cli/project.ts:50-55` prints it as `crank-mem: <message>.`.

### What is already tested

`grep -rn 'names no release\|HTTP 404\|could not extract\|no usable version\|could not make\|could not remove old versions\|could not download' tests/` finds only two lines, both unrelated (the search-model download in `tests/release.test.ts:398` and `tests/setup.test.ts:183`). The checksum test is `tests/self-update.test.ts:132-143`. The server-down `--check` test is `tests/self-update.test.ts:329-341`.

### Test conventions to match

Tests are black-box: they run the installed CLI as a child process and assert exit status, stdout/stderr and on-disk state. Match `tests/self-update.test.ts` exactly. Its building blocks:

- `setup()` (`tests/self-update.test.ts:31-47`):
  - makes a crank home `H` with installed copy `1.0.0` as `current`;
  - inits one project `P` there;
  - serves releases `1.0.0`, `1.1.0` and `1.2.0` from a release dir `R` with `1.1.0` latest;
  - returns `env` with `CRANK_RELEASE_URL` and a fake `bun` on `PATH`.
- `R` is laid out like the release host: `R/latest/download/<files>` and `R/download/v<V>/<files>`. The files are `crank-mem.tar.gz`, `crank-mem.tar.gz.sha256` (a line `<hex>  crank-mem.tar.gz`) and `release.json`. Every `releaseDir(...)` call returns a fresh copy, so a test may edit it.
- `current(H)` reads the `current` link (e.g. `"versions/1.0.0"`), and `versions(H)` lists `H/versions` sorted.
- `checkSetup()` (`:305-312`) gives a home and a server whose latest is `1.1.0`. Its env uses a trailing `/` on purpose.
- `servers` plus `afterEach` stop every started server and call `cleanup()`.
- `runInstalled(home, cwd, args, env)` (`tests/release-fixtures.ts:92-122`) runs `<home>/current/bin/crank-mem`. It puts a fresh fake `bun` first on `PATH`, made by `fakeTool("bun", "runtime")`. That fake exits 0 for `bun install` and runs every other call through the real runtime, so no real package install happens.
- `makeInstalledCopy(home, version)` (`tests/release-fixtures.ts:68-86`) creates `home/versions/<version>` and **repoints `home/current` at it**.
- `startReleaseServer(dir, { delayMs })` (`tests/release-fixtures.ts:238-247`) answers `GET /<path>` with `<dir>/<path>`, or 404 when the file is absent. With `delayMs` it answers each request that many milliseconds late.

The checksum test (`tests/self-update.test.ts:132-143`) is the exemplar to copy:

```ts
  test("a checksum mismatch changes nothing", async () => {
    const { H, R, env } = await setup();
    fs.writeFileSync(
      path.join(R, `latest/download/${TARBALL}.sha256`),
      `${"0".repeat(64)}  ${TARBALL}\n`,
    );
    const result = runInstalled(H, tempDir("crank-cwd-"), ["self-update"], env);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("checksum");
    expect(current(H)).toBe("versions/1.0.0");
    expect(versions(H)).toEqual(["1.0.0"]);
  }, 30_000);
```

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Run this file | `bun test tests/self-update.test.ts` | all pass; 21 tests at `f3a2e77`, 32 after this plan |
| Run one test | `bun test tests/self-update.test.ts -t "<name>"` | that test passes |
| Typecheck | `bun run typecheck` | exit 0 |
| Format | `bun run format` then `bun run format:check` | exit 0 |
| Lint gate | `bun run lint:health` | exit 0 (warnings normal) |
| Full suite | `caffeinate -i bun run test` | 0 fail (baseline at `f3a2e77`: 1,382 + 50 pass) |

Tests read the real model under `~/.crank/models`, so `crank-mem setup` must have run once on the machine. It has on the machine this plan was written on.

## Scope

**In scope** (the only file you should modify):
- `tests/self-update.test.ts`

**Out of scope** (do NOT touch):
- `src/cli/self-update.ts`, `src/cli/tool-install.ts`, `src/cli/updates.ts`. This is a tests-only plan. If a test shows a bug, pin the current behaviour and write the question down (see STOP conditions and Maintenance notes). Do not fix it.
- `tests/release-fixtures.ts` and `tests/fixtures/release-server.ts`. Everything needed can be done with the files they already export, by editing the release dir `R` on disk. If you think you need a new fixture, STOP and report.

## Git workflow

- Branch: `advisor/014-self-update-failure-tests`
- Conventional Commits that explain why, e.g. `test(self-update): pin what each failed download, unpack and switch leaves behind` (compare `test(text): pin that purge leaves no passage, index term or text byte` in the log).
- Do NOT push or open a PR unless the operator instructed it.

## Steps

Add every new test inside the existing `describe("self-update", …)` block, or inside `describe("self-update --check", …)` for the release-check cases. Reuse `setup()`, `checkSetup()`, `current`, `versions`, `servers` and `TARBALL`. Give each test the `30_000` timeout the neighbours use. New imports you may need at the top of the file are `spawnSync` from `node:child_process` and `crypto` from `node:crypto`. Also `childEnv` from `./helpers.ts`, and `fakeTool` (already imported) from `./release-fixtures.ts`.

Add this helper below `current()` for the cases that write their own tarball:

```ts
/** Serves `tarball` as the latest release, with a `.sha256` that matches it. */
function serveLatest(R: string, tarball: Buffer): void {
  const dir = path.join(R, "latest/download");
  fs.writeFileSync(path.join(dir, TARBALL), tarball);
  const sum = crypto.createHash("sha256").update(tarball).digest("hex");
  fs.writeFileSync(path.join(dir, `${TARBALL}.sha256`), `${sum}  ${TARBALL}\n`);
}
```

### Step 1: A release the host does not have changes nothing

Add two tests.

1. **`"a release missing from the host changes nothing"`.** After `setup()`, run `fs.rmSync(path.join(R, \`latest/download/${TARBALL}\`))`, then `runInstalled(H, tempDir("crank-cwd-"), ["self-update"], env)`. Assert:
   - `status` is `1`;
   - `stderr` contains `crank-mem: could not update (could not download`;
   - `stderr` contains `(HTTP 404)`;
   - `current(H)` is `"versions/1.0.0"`;
   - `versions(H)` equals `["1.0.0"]`.
2. **`"--to a tag the host does not have changes nothing"`.** Run `["self-update", "--to", "v9.9.9"]`. Assert:
   - `status` is `1`;
   - `stderr` contains `/download/v9.9.9/crank-mem.tar.gz (HTTP 404)`;
   - `current(H)` and `versions(H)` are unchanged, as above.

**Verify**: `bun test tests/self-update.test.ts -t "host does not have|missing from the host"` shows 2 pass.

### Step 2: A tarball that does not unpack, or names a bad version, changes nothing

1. **`"a tarball that does not unpack changes nothing"`.** Run `serveLatest(R, Buffer.from("not a tarball\n"))`, then `self-update`. Assert:
   - `status` is `1`;
   - `stderr` contains `could not extract crank-mem.tar.gz`;
   - `current(H)` is `"versions/1.0.0"`;
   - `versions(H)` equals `["1.0.0"]`. This also proves the `.incoming-*` scratch dir was removed, because `versions(H)` lists dot entries too.
2. **`"a release whose package.json names no usable version changes nothing"`.** Loop over two package bodies: `{ name: "crank-mem" }` (no version) and `{ name: "crank-mem", version: "../escape" }`, which fails `VERSION_NAME`. For each:
   - make `const src = tempDir("crank-badpkg-")`;
   - write `src/package.json` with `JSON.stringify(body)`;
   - pack it with `spawnSync("tar", ["-czf", out, "-C", src, "."])`, where `out = path.join(tempDir("crank-badtar-"), TARBALL)`, and expect status `0`;
   - run `serveLatest(R, fs.readFileSync(out))`, then `self-update`.

   Assert for each body:
   - `status` is `1`;
   - `stderr` contains `names no usable version`;
   - `current(H)` is `"versions/1.0.0"`;
   - `versions(H)` equals `["1.0.0"]`;
   - `fs.existsSync(path.join(H, "escape"))` is `false`.

   Use one `setup()` for both bodies, since nothing changes between them.

**Verify**: `bun test tests/self-update.test.ts -t "does not unpack|no usable version"` shows 2 pass.

### Step 3: Pin that an existing `versions/<v>` dir is kept, not replaced

**`"a version dir already installed is kept as it is, even when it does not prepare"`**:

1. Run `setup()`, then `makeInstalledCopy(H, "1.1.0")`. That repoints `current`, so put it back at `1.0.0` the way the helper does:

   ```ts
   const link = path.join(H, "current");
   fs.rmSync(`${link}.tmp`, { force: true });
   fs.symlinkSync(path.join("versions", "1.0.0"), `${link}.tmp`);
   fs.renameSync(`${link}.tmp`, link);
   ```

   Assert `current(H)` is `"versions/1.0.0"` before going on.
2. Delete `H/versions/1.1.0/dashboard/dist/.crank-version` so the existing 1.1.0 copy fails to prepare.
3. Run `self-update`, whose latest is 1.1.0. Assert:
   - `status` is `1`;
   - `stderr` contains `could not install 1.1.0 (the release's dashboard build is missing or not stamped 1.1.0)`;
   - `current(H)` is `"versions/1.0.0"`;
   - `fs.existsSync(path.join(H, "versions/1.1.0/dashboard/dist/.crank-version"))` is `false`. This pins that the downloaded release did **not** replace the broken dir.

**Verify**: `bun test tests/self-update.test.ts -t "already installed is kept"` shows 1 pass.

### Step 4: A `current` that cannot be replaced leaves the switch undone

`makeCurrent` fails only when the rename onto `<home>/current` fails. `runInstalled` always starts the CLI through `<home>/current/bin/crank-mem`, so this test starts the versioned launcher directly. Add a local helper next to `serveLatest`, copying `spawnInstalled` in `tests/release-fixtures.ts:104-122`:

```ts
/** Runs the launcher of `versions/<version>` directly, so the test may replace `current`. */
function runVersion(H: string, version: string, args: string[], env: Record<string, string>) {
  const result = spawnSync(path.join(H, "versions", version, "bin/crank-mem"), args, {
    cwd: tempDir("crank-cwd-"),
    encoding: "utf-8",
    timeout: 30_000,
    env: childEnv({
      CRANK_HOME: H,
      CODEX_HOME: tempDir("crank-codexhome-"),
      PATH: `${fakeTool("bun", "runtime").dir}:${process.env.PATH}`,
      ...env,
    }),
  });
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}
```

**`"a current that cannot be replaced keeps the old switch and says why"`**:

1. Run `setup()`. Then `fs.rmSync(path.join(H, "current"))`, `fs.mkdirSync(path.join(H, "current"))` and `fs.writeFileSync(path.join(H, "current/keep"), "x")`. A non-empty directory cannot be replaced by a rename.
2. Run `runVersion(H, "1.0.0", ["self-update"], env)`. Assert:
   - `status` is `1`;
   - `stderr` contains `could not make 1.1.0 the current version`;
   - `fs.lstatSync(path.join(H, "current")).isDirectory()` is `true`;
   - `versions(H)` contains `"1.1.0"`. This pins that the downloaded version stays installed after a failed switch.
3. Record what you see about leftover `current.<pid>.tmp` links: list `fs.readdirSync(H).filter((n) => n.startsWith("current.") && n.endsWith(".tmp"))`. Do not assert on it. Report the count in your final report, for the Maintenance note.

**Verify**: `bun test tests/self-update.test.ts -t "cannot be replaced"` shows 1 pass.

### Step 5: A failed repair after the switch fails the command but keeps the new version

**`"a project whose repair fails makes self-update exit 1 after the switch"`**:

1. Run `setup()`, then write `"{"` to `path.join(P, ".crank/config.local.json")`.
2. Run `self-update`. Assert:
   - `status` is `1`;
   - `current(H)` is `"versions/1.1.0"`, because the switch happened before the repair;
   - `stderr` contains `does not parse as a JSON object`.

**Verify**: `bun test tests/self-update.test.ts -t "repair fails"` shows 1 pass.

### Step 6: A version that cannot be pruned is reported and the update still finishes

**`"an old version that cannot be removed is reported and the update finishes"`**. Wrap it in `test.skipIf(process.getuid?.() === 0)`, because root ignores directory permissions.

1. Run `setup()`. Create `H/versions/0.9.0/locked/file`, then `fs.chmodSync(path.join(H, "versions/0.9.0/locked"), 0o555)`.
2. In a `try { … } finally { fs.chmodSync(path.join(H, "versions/0.9.0/locked"), 0o755) }`, run `self-update` and assert:
   - `status` is `0`;
   - `stderr` contains `could not remove old versions`;
   - `current(H)` is `"versions/1.1.0"`.

**Verify**: `bun test tests/self-update.test.ts -t "cannot be removed"` shows 1 pass. It may show as skipped if you run as root, which is acceptable.

### Step 7: The release check's three failures are recorded and reported

Inside `describe("self-update --check", …)`:

1. **`"a check against a host with no release.json reports the HTTP status"`.** Use `checkSetup()`. Delete `release.json` from the release dir before the run. `checkSetup` does not return the dir, so build it the same way in the test: `const R = releaseDir(["1.1.0"])`, `const server = await startReleaseServer(R)`, `servers.push(server)`, plus `makeModelHome()` and `makeInstalledCopy(H, "1.0.0")`. Then remove `R/latest/download/release.json` and run `["self-update", "--check"]` with `{ CRANK_RELEASE_URL: server.url }`. Assert:
   - `status` is `1`;
   - `stderr` contains `could not check for a release (`;
   - `stderr` contains `HTTP 404`;
   - `updateState(H).latest` is `null`, using the existing `updateState` helper at `:294`;
   - `updateState(H).error` contains `HTTP 404`.
2. **`"a release.json that names no release is reported"`.** Same setup. Write `"{}"` to `R/latest/download/release.json`. Assert:
   - `status` is `1`;
   - `stderr` contains `names no release`.
3. **`"a check that times out is reported and keeps the last known release"`.** Same setup, but start the server with `startReleaseServer(R, { delayMs: 12_000 })`.
   - First write `update.json` with a known latest: `fs.writeFileSync(path.join(H, "update.json"), JSON.stringify({ latest: { version: "1.0.5", tag: "v1.0.5", releasedAt: "2026-01-01T00:00:00.000Z" }, checkedAtMs: 1 }))`.
   - Run `--check`. It waits for the 10 s default timeout in `checkNow`.
   - Assert: `status` is `1`; `stderr` contains `could not check for a release (`; `stderr` contains `/latest/download/release.json`; `updateState(H).latest?.version` is `"1.0.5"`.
   - Give this test a `30_000` timeout.

**Verify**: `bun test tests/self-update.test.ts -t "no release.json|names no release|times out"` shows 3 pass. The timeout test takes about 10 s.

### Step 8: Gates

**Verify**:
- `bun test tests/self-update.test.ts` passes, with 11 more tests than at `f3a2e77`, minus one if Step 6 is skipped as root.
- `bun run typecheck` exits 0.
- `bun run format` then `bun run format:check` exits 0.
- `bun run lint:health` exits 0.
- `caffeinate -i bun run test` reports 0 fail.
- `git status --short` lists only `tests/self-update.test.ts`.

Commit.

## Test plan

This plan is the test plan. It adds 11 tests to `tests/self-update.test.ts`:

- Download 404 for latest; download 404 for `--to`.
- Tarball that does not unpack; package.json with no version or a bad version (two bodies, one test).
- Existing version dir kept.
- Rename onto `current` fails.
- Repair after the switch fails.
- An old version cannot be pruned.
- `--check` failures: HTTP 404, `{}` body, timeout.

Every test follows the checksum-mismatch test at `tests/self-update.test.ts:132-143`.

## Done criteria

- [ ] `bun test tests/self-update.test.ts` shows 0 fail, with 11 new tests (10 if run as root)
- [ ] For each of `could not download`, `could not extract`, `no usable version`, `could not make`, `could not remove old versions`, `names no release` and `HTTP 404`, `grep -c '<text>' tests/self-update.test.ts` prints at least `1`
- [ ] `bun run typecheck`, `bun run format:check` and `bun run lint:health` exit 0
- [ ] `caffeinate -i bun run test` reports 0 fail
- [ ] `git diff --stat f3a2e77 -- src/` is empty (no production change)
- [ ] `plans/README.md` status row updated, including the questions in Maintenance notes and the leftover-tmp count from Step 4

## STOP conditions

Stop and report back, without improvising, if:

- A test cannot reach its branch without changing production code or a fixture file. Name the branch and what blocked it, skip that test, and keep the others.
- A message the plan asserts on differs from the live code, for example someone reworded `could not extract`. That is drift; compare it against "Current state".
- Step 4's launcher run does not reach `makeCurrent`, for example `stderr` says `runs from an installed copy`. That means `installedCopy()` (`src/cli/version.ts:30-36`) did not recognise the versioned path. Report it, and do not work around it.
- Step 5's run exits `0`. That would mean a failing repair no longer fails `self-update`, which is behaviour worth reporting, not pinning.
- Any new test fails twice after a reasonable fix attempt to the test itself.

## Maintenance notes

- **Questions for the maintainer.** These tests pin each behaviour so it cannot change unseen; they do not endorse it.
  1. `fetchRelease` keeps an existing `versions/<v>` dir rather than replacing it from the verified download (`src/cli/tool-install.ts:198`). So a damaged copy can never be repaired by `self-update --to v<v>`. The user must delete the dir by hand. Step 3 pins this.
  2. After a failed switch (Step 4), the new version stays in `versions/` and a `current.<pid>.tmp` link may be left in the crank home. The next `self-update` reuses the version dir and removes its own tmp, but not one from another pid.
  3. A failed `upgrade --all` after the switch leaves the new version current, with exit 1 (Step 5). The daemon's auto-update path relies on that exit code.
- The timeout test costs about 10 s per run, because `self-update --check` uses `checkNow`'s 10 s default and the CLI has no flag to shorten it. If someone adds an env or flag for the timeout, shorten the test.
- If plan 004 (repair isolation in `upgrade --all`) lands, Step 5 should still hold: a project that fails repair still makes `upgrade --all` exit 1.
