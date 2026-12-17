# Plan 003: Redaction masks camelCase and `*_KEY` secrets and runs in linear time

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report. Do not improvise. When done, update the status row for this plan
> in `plans/README.md`, unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**: `git diff --stat f3a2e77..HEAD -- src/daemon/redact.ts tests/redact.test.ts`
> If either file changed since this plan was written, compare the
> "Current state" excerpts against the live code before you go on. On a
> mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: security
- **Planned at**: commit `f3a2e77`, 2026-12-16

## Why this matters

`redact()` in `src/daemon/redact.ts` is the only guard between a session's text and storage. Every digest observation and summary, every stretch of session text in `.crank/sessions.db`, and every consolidation bullet passes through it. Its keyed-value pattern lets several common secret shapes through whole:

- camelCase keys: `accessToken`, `refreshToken`, `SecretAccessKey`, `SessionToken`
- `*_KEY` names: `SESSION_KEY`, `ENCRYPTION_KEY`, `SECRET_KEY_BASE`
- `DB_PASS`
- Azure `AccountKey=`
- npm `_authToken=`
- four vendor token formats

A leaked value stays in `memory.db`, `sessions.db` and their daily snapshots, and is injected back into later sessions.

The same patterns also backtrack quadratically on long runs joined by `-`, `.` or `+`. Measured at commit `f3a2e77`, a string of `ab-ab-ab-…` costs:

| Length | Time |
|---|---|
| 15,000 chars | 223 ms |
| 60,000 chars | 1,915 ms |
| 200,000 chars | about 3 s, after the first pattern alone is fixed |

The second keyed pattern (URL credentials) shows the same curve, so a minified blob in a tool result stalls a digest job. After this plan, those shapes are masked and a 200,000-character input redacts in a few milliseconds.

## Current state

Files:
- `src/daemon/redact.ts` holds the whole redaction rule: vendor token shapes, PEM blocks and keyed values. It is 51 lines.
- `tests/redact.test.ts` holds pure-function tests for `redact` and `stripBlocks`, in four tables: vendor samples, keyed rows, near-misses and idempotence.

Callers (do not change them): `src/daemon/digest-job.ts` (11 calls), `src/daemon/consolidation-edits.ts` (3), `src/daemon/transcript.ts` (2), `src/cli/import-cerebrum.ts` (1).

`src/daemon/redact.ts:9-29`, the vendor list:

```ts
// Vendor token shapes, replaced whole.
const VENDOR_TOKENS: RegExp[] = [
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{22,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g, // OpenAI legacy and project keys, and Anthropic sk-ant-
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9_/-]+/g,
  /\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
  /\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}/g,
  /\bAIza[A-Za-z0-9_-]{35}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g,
  /\bhf_[A-Za-z0-9]{34,}/g,
  /\bnpm_[A-Za-z0-9]{36,}/g,
  /\bdckr_pat_[A-Za-z0-9_-]{20,}/g,
  /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}/g,
  /\bdo[opr]_v1_[a-f0-9]{64}/g,
  /\bshp(?:at|ss|ca|pa)_[a-fA-F0-9]{32}/g,
  /\bpypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{20,}/g,
  /https:\/\/(?:discord|discordapp)\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]+/g,
];
```

`src/daemon/redact.ts:35-51`, the keyed values and the entry point:

```ts
// Each keeps group 1 (the key and its punctuation) and masks group 2 (the value).
// A quoted value runs to its closing quote, a backslash or the end of the line; an
// unquoted one runs to the next whitespace, quote, backslash, comma or semicolon.
// Only password, passwd, passphrase and secret take a prefix with no separator (PGPASSWORD).
const KEYED_VALUES: RegExp[] = [
  /\b((?:[a-z0-9]+[_-])*(?:[a-z0-9]*(?:password|passwd|passphrase|secret)|pwd|private_key|api_key|apikey|api-key|access_token|auth_token|token|aws_secret_access_key|aws_session_token)(?:[_-]key)?\b\\?["']?\s*[:=]\s*\\?["']?)((?<=")[^"\\\r\n]+|(?<=')[^'\\\r\n]+|[^\s"'\\,;]+)/gi,
  /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)([^\s@/]+)(?=@)/gi,
  /\b(authorization\s*:\s*(?:(?:bearer|basic|token|digest)\s+)?)([^\s"'\\,;]+)/gi,
];

/** Replaces secrets in `text` with `[redacted]`. Always on: there is no switch. */
export function redact(text: string): string {
  let out = text.replace(PEM, MASK);
  for (const re of VENDOR_TOKENS) out = out.replace(re, MASK);
  for (const re of KEYED_VALUES) out = out.replace(re, `$1${MASK}`);
  return out;
}
```

Why the current patterns are slow: line 40 starts at every `\b`. On `ab-ab-ab-…` every `a` after a `-` is a word boundary, and from each one `(?:[a-z0-9]+[_-])*` consumes the rest of the chain before it fails and backtracks. That makes the cost O(n²). Line 41 has the same shape in `[a-z][a-z0-9+.-]*`, which also runs over `-`, `.` and `+` chains.

Why camelCase leaks: the keywords are spelled with a separator (`access_token`) and the pattern is case-insensitive. So `accessToken` reads as `accesstoken`, which matches no keyword, and bare `token` cannot match because it must start at a word boundary.

History. Read these with `crank-mem get 170 392 378` if `crank-mem` is on PATH:
- #170 added the `_`/`-` prefix group. It found that making the separator optional broke the near-miss `xtoken=abc`.
- #392 added quoted values running to the closing quote, and the `[a-z0-9]*` glue before password, passwd, passphrase and secret (for `PGPASSWORD`).

The tables in `tests/redact.test.ts` pin both behaviours. All of them must still pass.

The test file builds every vendor sample by concatenation, so no real-shaped token sits in this public repo. `tests/redact.test.ts:19`:

```ts
// Samples are built by concatenation so no literal real-shaped token sits in this public repo.
```

`tests/redact.test.ts:111-130`, the near-misses that must stay unmasked:

```ts
describe("redact leaves near-misses alone", () => {
  test.each([
    "max_tokens: 4096",
    "token_count = 5",
    "sk-short",
    "the password is wrong",
    "eyJhbGci",
    "https://example.com/a:b@c",
    "AKIA",
    "secretary: Bob",
    "ghp_short",
    "xtoken=abc",
    "password_hint: blue",
    "refresh_token_ttl=30",
    "input_tokens=12",
    "token-limit: 5",
    "",
  ])("%j", (input) => {
    expect(redact(input)).toBe(input);
  });
```

Conventions:
- Comments keep only a current constraint that the code cannot show. See the `withLock` comments in `src/hooks/lib/lock.ts` for the style.
- Write prose in active voice and plain words.
- Keep each regex as a literal in the existing arrays. Do not build regexes from strings, because escaping mistakes are silent.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| One test file | `bun test tests/redact.test.ts` | `0 fail` |
| Typecheck | `bun run typecheck` | exit 0, no output after the two `tsc` lines |
| Format | `bun run format` then `bun run format:check` | exit 0, "All matched files use the correct format." |
| Lint | `bun run lint:health` | exit 0 (warnings are normal) |
| Full suite | `caffeinate -i bun run test` | exit 0; baseline at `f3a2e77` is 1,382 + 50 pass, 0 fail, about 2 min |

The full suite needs `crank-mem setup` to have run once on the machine. It has run here.

## Scope

**In scope** (the only files you should modify):
- `src/daemon/redact.ts`
- `tests/redact.test.ts`

**Out of scope** (do NOT touch, even though they look related):
- `src/hooks/lib/config.ts` → `SENSITIVE_GLOBS` and `isSensitiveFile`. Those decide which *files* are never read. Changing them also requires `tests/consolidation.test.ts` → `DENY_SETTINGS` to change, and an ADR 0011 re-probe.
- `src/daemon/transcript.ts` and every caller of `redact`. The function's signature and its "always on" contract stay as they are.
- The PEM pattern (`redact.ts:32-33`) and the third keyed pattern (`authorization`). Neither has the backtracking shape.
- A `Cookie:` header pattern. It is deliberately deferred (see Maintenance notes).

## Git workflow

- Branch: `advisor/003-close-redaction-gaps`
- This is a security fix, so the Conventional Commit needs a body. Example, matching `git log` style:
  ```
  fix(redact): mask camelCase and *_KEY secrets and keep redaction linear

  accessToken, SESSION_KEY, SecretAccessKey, DB_PASS, AccountKey and npm
  _authToken values reached memory.db whole, and a long hyphen-joined run made
  each keyed pattern backtrack quadratically (60k chars took 1.9 s).
  ```
- Do NOT push or open a PR unless the operator told you to.

## Steps

### Step 1: Add the failing tests first

Append the block below to the end of `tests/redact.test.ts`. It goes after the last `});` of `describe("redact leaves near-misses alone", …)`. It reuses the file's `describe`, `expect`, `test` and `redact` imports. Every value is the fake placeholder `abcdEFGH1234zzzz` or a concatenation, so no real-shaped token appears.

```ts
// A fake value; no real secret has this shape.
const V = "abcdEFGH1234zzzz";

describe("redact catches camelCase, *_KEY and newer vendor shapes", () => {
  test.each([
    ["Stripe webhook", "whsec_" + "a1".repeat(16)],
    ["Google OAuth client secret", "GOCSPX-" + "a1".repeat(14)],
    ["Google OAuth access token", "ya29." + "a1".repeat(30)],
    ["Slack app-level", "xapp-" + "1-" + "A0123456789-" + "0123456789012-" + "abcdef"],
  ])("%s", (_vendor, sample) => {
    expect(redact(`x ${sample} y`)).toBe("x [redacted] y");
  });

  test.each([
    [`accessToken: ${V}`, "accessToken: [redacted]"],
    [`"refreshToken": "${V}"`, '"refreshToken": "[redacted]"'],
    [`myAccessToken: ${V}`, "myAccessToken: [redacted]"],
    [`SECRET_KEY_BASE=${V}`, "SECRET_KEY_BASE=[redacted]"],
    [`SESSION_KEY=${V}`, "SESSION_KEY=[redacted]"],
    [`ENCRYPTION_KEY=${V}`, "ENCRYPTION_KEY=[redacted]"],
    [`SIGNING_KEY=${V}`, "SIGNING_KEY=[redacted]"],
    [`APP_KEY=${V}`, "APP_KEY=[redacted]"],
    [`"SecretAccessKey": "${V}"`, '"SecretAccessKey": "[redacted]"'],
    [`"SessionToken": "${V}"`, '"SessionToken": "[redacted]"'],
    [`privateKey: ${V}`, "privateKey: [redacted]"],
    [`secretKey=${V}`, "secretKey=[redacted]"],
    [`DB_PASS=${V}`, "DB_PASS=[redacted]"],
    [`AccountKey=${V};EndpointSuffix=core`, "AccountKey=[redacted];EndpointSuffix=core"],
    [`SharedAccessKey=${V}`, "SharedAccessKey=[redacted]"],
    [`//registry.npmjs.org/:_authToken=${V}`, "//registry.npmjs.org/:_authToken=[redacted]"],
    [`redis://:${V}@cache:6379`, "redis://:[redacted]@cache:6379"],
  ])("%j", (input, expected) => {
    expect(redact(input)).toBe(expected);
  });

  test.each([
    "keyboard: us",
    "monkey = 3",
    "tokenizer: bpe",
    "passthrough: true",
    "pass = 3",
    "bypass=1",
    "compass=north",
    "primary_key = id",
    "sort_key: name",
    "cache_key = k",
    "foreign_key=user_id",
    "key = 3",
    "access_key_id: AKID",
    "api_key_id: 5",
    "maxTokens: 4096",
    "refreshTokenTtl=30",
    "sessionKeyLength = 32",
    "see http://host:8080/x@y",
  ])("leaves %j alone", (input) => {
    expect(redact(input)).toBe(input);
  });

  // 200 ms is about 50 times what a linear pass took on a laptop (about 4 ms), so a
  // slow CI machine or a loaded parallel lane still passes, while the old quadratic
  // patterns (about 3 s per chain) fail.
  test("a 210,000-character joined run redacts in linear time", () => {
    for (const sep of ["-", ".", "+", "_"]) {
      const chain = `ab${sep}`.repeat(70_000);
      const started = performance.now();
      redact(chain);
      expect(performance.now() - started).toBeLessThan(200);
    }
  });
});
```

**Verify**: `bun test tests/redact.test.ts` → `171 pass` and `22 fail`. That count was measured against the code at `f3a2e77`. The 22 `(fail)` lines are:
- the 4 vendor samples
- all 17 keyed rows
- the timing test

Every one of the 153 tests that existed before still passes. The "leaves %j alone" rows pass already. If any pre-existing test fails, STOP.

### Step 2: Add the four vendor shapes

In `src/daemon/redact.ts` → `VENDOR_TOKENS`, add three lines. Keep the array's order: put each line after the existing line named in its `after` column.

| After | Add |
|---|---|
| `/\bxox[abprs]-[A-Za-z0-9-]{10,}/g,` | `/\bxapp-\d-[A-Za-z0-9-]{10,}/g,` |
| `/\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}/g,` | `/\bwhsec_[A-Za-z0-9]{24,}/g,` |
| `/\bAIza[A-Za-z0-9_-]{35}/g,` | `/\bGOCSPX-[A-Za-z0-9_-]{24,}/g,` then `/\bya29\.[A-Za-z0-9_-]{20,}/g,` |

**Verify**: `bun test tests/redact.test.ts -t "newer vendor"` → the 4 vendor rows pass, and 0 of the vendor rows fail.

### Step 3: Replace the first keyed pattern with a linear, camelCase-aware one

Replace `redact.ts:40`, the first element of `KEYED_VALUES`, with this literal exactly:

```ts
  /(?<![a-z0-9])((?:[a-z0-9]*(?:password|passwd|passphrase|secret)|(?<=[_-])pass|pwd|token|secret[_-]?key[_-]?base|[a-z0-9]*(?:access|refresh|auth|session)[_-]?token|[a-z0-9]*(?:api|private|secret|session|encryption|signing|app|master|account|shared[_-]?access|secret[_-]?access)[_-]?key|aws_secret_access_key|aws_session_token)(?:[_-]key)?\b\\?["']?\s*[:=]\s*\\?["']?)((?<=")[^"\\\r\n]+|(?<=')[^'\\\r\n]+|[^\s"'\\,;]+)/gi,
```

What changed, and why:

- **The start.** The old start `\b((?:[a-z0-9]+[_-])*` becomes `(?<![a-z0-9])(`. A match may now begin right after `_` or `-`, which is what the repeated prefix group existed to reach. The prefix group is gone, so nothing backtracks over a long chain. Group 1 now starts at the keyword segment, and `replace` keeps everything before the match untouched, so the output for every old input is unchanged. The lookbehind still refuses a start inside an alphanumeric run, so `xtoken=abc` stays unmasked, as #170 requires.
- **Separators between words.** The `[_-]?` between words matches `access_token`, `access-token` and `accessToken` alike, because the flag `i` folds case.
- **Glue on multi-word keys.** `[a-z0-9]*` glue is allowed before the multi-word keys (`myAccessToken`, `awsSecretAccessKey`), but never before bare `token` or `pwd`. That keeps `xtoken` safe.
- **`pass`.** Plain `pass` only matches after `_` or `-` (`DB_PASS`, `--pass`). This keeps `pass = 3`, `bypass=1` and `passthrough: true` unmasked.
- **`*_key` names.** These are listed by name (session, encryption, signing, app, master, account, shared access, secret access). A generic `_key` would mask `primary_key`, `sort_key`, `cache_key` and `foreign_key`.

Then update the comment above `KEYED_VALUES` (`redact.ts:35-38`) so it states only the current constraints. Replace its last line ("Only password, passwd, passphrase and secret take a prefix with no separator (PGPASSWORD).") with these two lines:

```ts
// A key starts after any character but a letter or digit, so camelCase and _-joined names
// match while a word that only contains a keyword (xtoken) does not.
```

**Verify**: `bun test tests/redact.test.ts` → every keyed row passes except possibly `redis://:…`, which Step 4 fixes. All 153 old tests still pass. The timing test may still fail, because Step 4 is not done yet.

### Step 4: Bound the URL scheme and allow an empty user

Replace `redact.ts:41`, the second element of `KEYED_VALUES`, with:

```ts
  /\b([a-z][a-z0-9+.-]{0,31}:\/\/[^\s:/@]*:)([^\s@/]+)(?=@)/gi,
```

- `{0,31}` bounds the scheme. URI schemes are short (`postgresql+psycopg2` is 19 characters), so each start position now does constant work instead of scanning the whole chain.
- `*` instead of `+` before the colon lets `redis://:secret@host`, a password with no user, be masked.

**Verify**: `bun test tests/redact.test.ts` → `0 fail`. The total is 153 plus the count of new tests (193 at plan time).

### Step 5: Run every gate

**Verify**, in order:
1. `bun run format` and then `bun run format:check` → exit 0.
2. `bun run typecheck` → exit 0.
3. `bun run lint:health` → exit 0.
4. `caffeinate -i bun run test` → exit 0, 0 fail in both lanes.

## Test plan

All new tests go in `tests/redact.test.ts`, in the one new `describe` from Step 1. Follow the existing table style (`test.each([...])("%j", …)`) and the concatenation rule for vendor samples. They cover:
- **New vendor shapes**: Stripe `whsec_`, Google `GOCSPX-` and `ya29.`, Slack `xapp-`.
- **Each leak the audit found**: camelCase, `*_KEY`, `SECRET_KEY_BASE`, `DB_PASS`, the Azure keys, npm `_authToken`, and a URL with an empty user.
- **New near-misses that must stay unmasked**: words containing key, token or pass; generic `*_key` names; the camelCase length and ttl names; a URL whose `@` follows a path.
- **A linear-time guard** on four separators.

The existing idempotence test (`tests/redact.test.ts:132-138`) still covers the old rows. Expected at the end: `bun test tests/redact.test.ts` → about 193 pass, 0 fail.

## Done criteria

- [ ] `bun test tests/redact.test.ts` exits 0, and the "redact catches camelCase, *_KEY and newer vendor shapes" describe exists and passes.
- [ ] `grep -n '(?:\[a-z0-9\]+\[_-\])\*' src/daemon/redact.ts` returns no match. The unbounded prefix group is gone.
- [ ] `grep -c 'whsec_\|GOCSPX-\|ya29\\\.\|xapp-' src/daemon/redact.ts` prints `4`.
- [ ] `bun run typecheck`, `bun run format:check` and `bun run lint:health` each exit 0.
- [ ] `caffeinate -i bun run test` exits 0.
- [ ] `git status --short` lists only `src/daemon/redact.ts`, `tests/redact.test.ts` and `plans/README.md`.
- [ ] The `plans/README.md` status row for 003 is updated.

## STOP conditions

Stop and report back. Do not improvise if:
- The drift check shows `src/daemon/redact.ts` changed and line 40 or 41 no longer matches the excerpt above.
- Any of the 153 pre-existing tests in `tests/redact.test.ts` fails after Step 3 or Step 4. The regex was verified against all of them at `f3a2e77`, so a failure means drift or a typo. Do not loosen an old expectation to make it pass.
- The timing test fails after Step 4 with a time over 200 ms on every separator. That means a pattern still backtracks; report which separator was slow.
- A near-miss you did not expect to change gets masked anywhere else in the suite, for example a digest-job test whose fixture text contains `pass` or `_key`. Report the input rather than narrowing the regex on your own.
- The fix seems to need a change outside the two in-scope files.

## Maintenance notes

- **Adding a keyword.** Add it to the alternation and add a row to both the keyed table and the near-miss table. Every past bug here (#170, #378, #392) was a shape nobody had listed.
- **Keep the start lookbehind.** Never reintroduce a repeated `(…[_-])*` prefix. The lookbehind start reaches the same names without it, and the timing test guards that.
- **Deferred: `Cookie:` headers.** `Cookie: session=…` leaks today. Masking every cookie value would also hide harmless ids, so it needs its own decision.
- **Deferred: generic `*_KEY`.** A generic `*_KEY` rule (any name ending `_key`) was rejected because it masks `primary_key`, `sort_key` and similar. Add specific names instead.
- **Review focus.** Check that the new regex literal is byte-for-byte the one in Step 3. A missing backslash in `\\?["']?` would silently change which quoted values mask.
