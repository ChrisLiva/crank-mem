import { describe, expect, test } from "bun:test";
import { redact, stripBlocks } from "../src/daemon/redact.ts";

describe("stripBlocks", () => {
  test.each([
    ["a <private>x</private> b", "a  b"],
    ["a <system-reminder>\nline\n</system-reminder>b", "a b"],
    ["keep <private>open to the end\nmore", "keep "],
    ["keep <system-reminder>open", "keep "],
    ["<private>all of it</private>", ""],
    ["no tags", "no tags"],
    ["", ""],
    ["<private>a</private> mid <private>b</private>", " mid "],
  ])("%j", (input, expected) => {
    expect(stripBlocks(input)).toBe(expected);
  });
});

// Samples are built by concatenation so no literal real-shaped token sits in this public repo.
const VENDOR_SAMPLES: [string, string][] = [
  ["AWS access key", "AKIA" + "IOSFODNN7EXAMPL" + "E"],
  ["AWS temporary key", "ASIA" + "IOSFODNN7EXAMPL" + "E"],
  ...["ghp_", "gho_", "ghu_", "ghs_", "ghr_"].map((p): [string, string] => [
    `GitHub ${p}`,
    p + "a1".repeat(18),
  ]),
  ["GitHub fine-grained", "github_" + "pat_" + "11A".repeat(10)],
  ["Anthropic", "sk-" + "ant-api03-" + "a1".repeat(20)],
  ["OpenAI project", "sk-" + "proj-" + "a1".repeat(20)],
  ["OpenAI legacy", "sk-" + "a1".repeat(20)],
  ...["b", "a", "p", "r", "s"].map((k): [string, string] => [
    `Slack xox${k}-`,
    "xox" + k + "-" + "1234567890-" + "abcdefghijkl",
  ]),
  ["Slack webhook", "https://hooks.slack.com/" + "services/T0000/B0000/" + "a1".repeat(12)],
  ["JWT", "eyJ" + "hbGciOiJIUzI1NiJ9" + ".eyJ" + "zdWIiOiIxIn0" + "." + "a1".repeat(10)],
  ["Stripe secret", "sk_" + "live_" + "a1".repeat(12)],
  ["Stripe restricted", "rk_" + "test_" + "a1".repeat(12)],
  ["Google API key", "AIza" + "a1".repeat(17) + "b"],
  ["GitLab", "glpat-" + "a1".repeat(10)],
  ["Hugging Face", "hf_" + "a1".repeat(17)],
  ["npm", "npm_" + "a1".repeat(18)],
  ["Docker", "dckr_" + "pat_" + "a1".repeat(14)],
  ["SendGrid", "SG." + "a1".repeat(11) + "." + "b2".repeat(21) + "c"],
  ...["dop_", "doo_", "dor_"].map((p): [string, string] => [
    `DigitalOcean ${p}`,
    p + "v1_" + "a1".repeat(32),
  ]),
  ...["shpat_", "shpss_", "shpca_", "shppa_"].map((p): [string, string] => [
    `Shopify ${p}`,
    p + "a1".repeat(16),
  ]),
  ["PyPI", "pypi-" + "AgEIcHlwaS5vcmc" + "a1".repeat(20)],
  [
    "Discord webhook",
    "https://discord.com/api/" + "webhooks/123456789012345678/" + "a1".repeat(30),
  ],
];

describe("redact vendor tokens", () => {
  test.each(VENDOR_SAMPLES)("%s", (_vendor, sample) => {
    expect(redact(`x ${sample} y`)).toBe("x [redacted] y");
  });
});

const KEYED_ROWS: [string, string][] = [
  ["password=hunter2hunter2", "password=[redacted]"],
  ['{"api_key": "abc123def"}', '{"api_key": "[redacted]"}'],
  ['{\\"password\\": \\"hunter2\\"}', '{\\"password\\": \\"[redacted]\\"}'],
  [
    "aws_secret_access_key = " + "wJalrXUtnFEMI" + "K7MDENGbPxRfiCY" + "EXAMPLEKEY",
    "aws_secret_access_key = [redacted]",
  ],
  ["AWS_SESSION_TOKEN=" + "FwoGZXIvYXdz" + "a1".repeat(20), "AWS_SESSION_TOKEN=[redacted]"],
  ["TOKEN: abc", "TOKEN: [redacted]"],
  ["postgres://app:hunter2@db.example.com/x", "postgres://app:[redacted]@db.example.com/x"],
  ["Authorization: Bearer abc.def.ghi", "Authorization: Bearer [redacted]"],
  ["authorization: basic dXNlcjpwYXNz", "authorization: basic [redacted]"],
  [
    "-----BEGIN RSA " + "PRIVATE KEY-----\nMIIabc\n-----END RSA " + "PRIVATE KEY-----",
    "[redacted]",
  ],
  ["-----BEGIN " + "PRIVATE KEY-----\nMIIabc\n-----END " + "PRIVATE KEY-----", "[redacted]"],
  ["a -----BEGIN " + "PRIVATE KEY-----\nMIIabc\nMIIdef", "a [redacted]"],
  ["password=", "password="],
  ['{"api_key": ""}', '{"api_key": ""}'],
  ["DB_PASSWORD=hunter2", "DB_PASSWORD=[redacted]"],
  ["OPENAI_API_KEY=abc123xyz", "OPENAI_API_KEY=[redacted]"],
  ["GITHUB_TOKEN=ghx123abc", "GITHUB_TOKEN=[redacted]"],
  ["SECRET_KEY=django-xyz", "SECRET_KEY=[redacted]"],
  ["client_secret: s3cr3t", "client_secret: [redacted]"],
  ["x-api-key: abc123", "x-api-key: [redacted]"],
  ["MY_APP_SECRET=v4lue", "MY_APP_SECRET=[redacted]"],
  ["SLACK_BOT_TOKEN=v4lue", "SLACK_BOT_TOKEN=[redacted]"],
  ["api_key: 'a b'", "api_key: '[redacted]'"],
  ['{"password": "a b", "user": "bob"}', '{"password": "[redacted]", "user": "bob"}'],
  ["PGPASSWORD=hunter2 psql", "PGPASSWORD=[redacted] psql"],
  ["private_key=abc", "private_key=[redacted]"],
  ["passphrase: abc", "passphrase: [redacted]"],
  ["CLIENTSECRET=abc", "CLIENTSECRET=[redacted]"],
  ['password: "abc def', 'password: "[redacted]'],
  ['password: "abc\nnext line', 'password: "[redacted]\nnext line'],
];

describe("redact keyed values", () => {
  test.each(KEYED_ROWS)("%j", (input, expected) => {
    expect(redact(input)).toBe(expected);
  });
});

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

  test.each([
    ...VENDOR_SAMPLES.map(([, sample]) => `x ${sample} y`),
    ...KEYED_ROWS.map(([input]) => input),
  ])("is idempotent on %j", (input) => {
    const once = redact(input);
    expect(redact(once)).toBe(once);
  });
});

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

  test("masks a URL password when the URL is glued to a long alphanumeric run", () => {
    const run = "a1b2c3d4".repeat(4) + "X";
    expect(redact(`${run}postgres://admin:hunter2@db:5432`)).toBe(
      `${run}postgres://admin:[redacted]@db:5432`,
    );
  });

  test("a long run before or after a URL scheme redacts in linear time", () => {
    for (const text of [
      "a".repeat(210_000) + "://" + "b".repeat(210_000),
      "a://b:".repeat(35_000),
    ]) {
      const started = performance.now();
      redact(text);
      expect(performance.now() - started).toBeLessThan(200);
    }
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
