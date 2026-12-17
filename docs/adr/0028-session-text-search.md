# 0028 — Session text is searched as passages, under a rate the owner lowered after the reading

Date: 2026-12-16. Status: accepted.

## Context

ADR 0025 keeps the prose of every digested stretch in `.crank/sessions.db`, and until now nothing
read it. This ADR records the search over it: what a **passage** is (a part of a session's text),
how the search was measured, and what the measurement showed.

`scripts/text-search-eval.ts` scores `src/cli/recall-search.ts` → `passageLines`, the lines a plain search
prints, on a labelled set, with no model call, against copies of the stores. Its `KEEP` was fixed
before the set existed: the group `lost` (questions whose detail the memory had lost, as against
`kept`, which the memory states) must show a passage holding at least half of the quoted answer in
0.50 of its cases, and the passage part of a search must take at most 100 ms at p95. The set has 239
cases of the 304 written (65 removed by review), 151 `lost` (62 of them `partial`, where the memory
holds the topic but not the detail) and 88 `kept`, split by session into a tuning half (116 cases,
76 `lost`) and a held-back half (123 cases, 75 `lost`). Every label is model-written and
model-reviewed; no person has read one. The readings are in `.crank/eval/text-search/_state.json`
and `narrative.md`, which git does not hold.

| Reading | `lost` hit | Other | Rule |
|---|---|---|---|
| Probe: queries made from stored passages, 61 cases, then the same set shifted | 0.66 (40 of 61), then 0.00 (0 of 61) | `ms p95` 12 | harness check, `keep PASS` |
| Tuning half, baseline, `PASSAGE_CHARS` 1500, 2 lines | 0.36 (27 of 76) | `kept` 0.40, `ms p95` 41 | `keep FAIL` |
| Tuning half, projects merged by match strength | 0.42 (32 of 76), 5 gained, 0 lost | `kept` 0.45 | kept |
| Tuning half, 5 lines | 0.51 (39 of 76) | `kept` 0.53, `ms p95` 41 | `keep PASS` |
| Held-back half, before any change | 0.29 (22 of 75) | | |
| Held-back half, once, at the winner | 0.37 (28 of 75) | `kept` 0.38, `ms p95` 39, 0 errors | `keep FAIL` at 0.50 |
| Tuning half, preview cut only for the hits returned | 0.51 (39 of 76), every line byte-identical | `ms p95` 19, from 138 | `keep PASS` |
| Tuning half, any-word retry without common words | 0.51 (39 of 76), 1 gained, 1 lost | `kept` 0.53, `ms p95` 17 | `keep PASS`, kept |
| Held-back half, regression floor, same change | 0.37 (28 of 75), 0 changed | `kept` 0.38, `ms p95` 17, 0 errors | `keep PASS` |

The held-back half was read once as the gate. It read 0.37 against the bar of 0.50, and the
runner printed `keep FAIL`. The owner then lowered `KEEP.hitMin` to one in three on 2026-12-16,
and the same rows read `keep PASS`. The rate was lowered after the reading; it was not fixed
before it. It is a regression floor, not a test the search passed: each rate carries ±0.11 over
75 cases, so 0.37 cannot be told from one in three, and the tuning half's 0.51 against the held-back
0.37 is the cost of choosing the line count on that half plus the two halves' noise. The measured gain is the paired one:
+0.08 ±0.06 on the held-back half over the code as it stood before the merge by match strength, 6 cases gained and none lost.

Other readings:

- Passage size: `PASSAGE_CHARS` 600, 1000, 1500, 2200, 3000, 4500 and 7000 read 0.41, 0.39, 0.36,
  0.38, 0.33, 0.36 and 0.38 on the tuning half's `lost` group, all inside the noise of 0.12. Size
  was therefore chosen by what the embedding model can read.
- Lines shown, after the merge: 2, 3, 4 and 5 lines read 0.42, 0.46, 0.49 and 0.51 on `lost`.
- Alternatives simulated on the 63 crank-mem `lost` tuning cases, hits at 2 lines: the shipped
  keyword ranking 26, any-term matching 26, term-coverage weights 27 and 28, a neighbour boost 23,
  a session scored by its top 3 passages 24, vectors alone 16, and keyword and vector lists fused
  per passage 25 to 31 with `kept` falling from 18 to 12 of 35. None beat the floor.
- Vectors: the hybrid arm read `lost` hit 0.32 (session 0.51, `ms+v p95` 55) on the tuning half
  against the baseline's 0.36, and the runner printed `vectors DROP`. The held-back half was not run
  with vectors.
- Why the rest miss, on 37 crank-mem `lost` cases after the merge: the right session was shown by a
  passage far from the answer in 13, the answer was its session's best passage but the session
  ranked 3 to 5 in 7 and 6 or lower in 3, the answer passage held under half the query's terms in 6,
  another passage stood for a session ranked 3 or lower in 5, and the passage was within 2 of the
  answer in 3.

Findings that shaped the build, each from a probe run before it:

- A 2,000-character slice of stored text is 500 to 818 tokens (median 601) for
  `Xenova/all-MiniLM-L6-v2` (`EMBED_MODEL`), whose `model_max_length` is 512; 268 of 274 samples ran
  over. At 1,200 characters none of 677 sampled passages exceeded 512 tokens, at 1,500 3.1% did (max
  607), at 1,800 34.3% did. One passage embeds in about 29 ms.
- FTS5 external content with `porter unicode61`, `bm25()`, `snippet()`, the `secure-delete` option
  and `delete-all` work under bun 1.4.5 (SQLite 3.54.0) and node 26.15.0 (SQLite 3.55.0). The
  purge statements, one `BEGIN IMMEDIATE`, then `VACUUM` and `wal_checkpoint(TRUNCATE)`, left no
  byte of a stored token in the file, and the next `passages` id stayed above every earlier one.
- Under bun 1.4.5 `… WHERE passages_fts MATCH ? AND rowid = ?` (or `rowid IN (?)`) with a bound JS
  number returns every matching row; `rowid = CAST(? AS INTEGER)`, a range `rowid >= ? AND rowid <= ?`
  and a join on the passage id return the one row, and node returns the one row in every form. The
  listing statement joins; the preview lookup of one hit filters `rowid` by a range.
- `snippet()` costs about ten times the ranking: over the frozen text the listing took 125 ms at p95
  with a snippet per row read (244 rows a query, to reach `LIST_DEPTH` sessions) and 13 ms without.
  The listing reads no snippet, and `searchPassages` cuts one for each hit it returns.
- `bm25()` inside a subquery under `GROUP BY` fails with `unable to use function bm25 in the
  requested context`, and a `rank` column read through that subquery is 0 for every row. The
  listing orders by `bm25` in its outer statement and `onePerSession` keeps each session's first
  row in JS.
- Passages and their index add 17,977,344 bytes to a 9,297,920-byte file and build in 198 ms. Of
  the 66 recorded searches, 42 match every word somewhere and 17 yield fewer than 2 sessions, which
  is why the keyword list falls back to any term when no passage holds them all. The retry dropped
  no common word at first, so on a store with many passages it ranked nearly every one: a synthetic
  store of 40 sessions and 8,000 passages took 2.1 s a search while the listing paged with `OFFSET`.
  The listing now reads one ranked pass until it holds `LIST_DEPTH` sessions, and the retry keeps
  only `memory-search.ts` → `contentTerms`, the rule the store's search uses; that store then took
  8.1 ms. Replaying the 66 recorded searches, 25 take the retry, 4 of them show a different top 5
  without common words, and none comes back empty.
- Vectors at 7,073 passages: float32 took 14.5 MB and about 11 ms a scan; one byte a number took
  2.9 MB and 13.5 ms. At 84,876: 174.3 MB and 124 ms against 34.9 MB and 65 ms.

## Decision

- **The search is a separate section, never part of the ranked list.** A plain `crank-mem search`
  prints its ranked list unchanged, then `Session text (open one: crank-mem get <id>):` and up to
  `TEXT_LINES` (5) passage lines, one per session, as `<name>#t<id> <date> <preview>`. The date and
  `--since` read the stretch's `end_ts`, when the conversation happened, because 95 of the 105
  stretches in this repo were stored by the back-fill on one day. `--type` of another kind and
  `--file` leave the section out; `--type text` lists only passages, up to `--limit`, one per
  session. The first design showed 2 lines; the tuning half chose 5, and the owner accepted it.
- **`crank-mem get '#t<id>'` opens a passage in full** with its position among its session's
  passages and the handles of the passages before and after it. A handle holds until the next
  re-cut and then answers as not found: `passages.id` is `AUTOINCREMENT`, so no later passage takes
  an expired id.
- **Passages are cut to fit the embedding model's 512 tokens.** `PASSAGE_CHARS` stays 1500, the size
  at which 3.1% of passages run over 512 tokens, since the sweep found no size better than another.
  `cutPassages` ends a passage at the last block start in its second half, else at a blank line,
  else at a line end, else at the limit, so the passages join back to the stretch's text. A change
  of `PASSAGE_CHARS` re-cuts every stored stretch on the next write open, which expires every handle.
- **Passages, their index and their vectors live in `sessions.db`**, written in the same
  transaction as the text through `src/daemon/text-store.ts`, and `purge` deletes all three. Each
  passage keeps its own copy of the text, so the file holds about three times the size of the text
  alone. Nothing under `src/hooks/` opens or names `sessions.db`; the search is in `src/daemon/` and
  `src/cli/`. An older file is cut on its next write open and by `crank-mem upgrade`.
- **Linked projects' text is searched, one way, as the ranked list is.** `passageLines` merges the
  searched project's lines with its linked projects' by `strength` (the negated `bm25`), not by
  rank: with rank-based scores every row of the baseline gave the second line to the linked
  project's top passage, because the tops tied. A project whose own switch is off contributes
  nothing, and `get` refuses its handles.
- **The any-word retry drops common words.** When no passage holds every term, the keyword list
  matches any of the query's `contentTerms` (stop words and punctuation-only terms dropped, each
  term once, at most 32), as the store's search does; a query of common words alone lists no
  passage. The eval read no change in hit rate either way (1 gained, 1 lost on the tuning half,
  none on the held-back half); the rule ships for the bounded cost and the one rule shared with the
  store's search, at the owner's request.
- **Vectors did not ship.** The eval printed `vectors DROP`. The vector code stays: `passage_vectors`
  at one signed byte a number, `putPassageVectors`, `unembeddedPassages`, `TextWriter` →
  `unembedded` and `putVectors`, the vector list in `searchPassages`, and the eval's `--vectors`
  arm, so a later run can test vectors again. No daemon job embeds passages, so a real store holds
  none and the search is by keyword.
- **The gate is a floor of one in three.** `KEEP.hitMin` is `1 / 3`, lowered by the owner after the
  held-back half read 0.37, as the Context records.

## Consequences

- The section shows the detail in about one case of three (0.37 on the held-back half, within
  ±0.11 of one in three). It is a pointer for an agent to open, not an answer, and the ranked list
  above it is the same bytes as before.
- `sessions.db` grows about three times as fast as the text alone. No snapshot, age limit or
  retention applies to it; the owner deferred that.
- A release from before passages reads the file's schema as newer than it knows, which pauses text
  capture and its back-fill. `crank-mem rollback` checks only the versions of `memory.db` and
  `preferences.db`, so it does not refuse. The owner accepted this. The stores are cut when the
  branch reaches `main`: the next write open of each project's file cuts it, and so does `upgrade` while session text is on.
- A search that shows only passages is not a zero-result search in the usage figures; the usage line
  records the passage ids shown and the ids `get` opens.
- A linked project's busy `sessions.db` adds up to 200 ms to a search, the wait of every store read.
- Preview quality, whether an agent opens a handle and the `kept` group (which gates nothing) are
  not measured, and every label is model-written. Re-run the eval before changing `PASSAGE_CHARS`,
  `TEXT_LINES` or the merge.
- If vectors are tried again, the scan grows with the text: 65 ms at 84,876 passages in the compact
  form, against the 100 ms budget the eval's `ms+v p95` line reads.
