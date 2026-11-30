# 0020 — Projects are identified by their git root commit

Date: 2026-11-29. Status: accepted.

## Context

Every anchor that crosses projects (`observation_refs.project`, `project_links`, `digests.origin`)
stores a project name: `.crank/config.json` `name`, defaulting to the folder basename
(`src/hooks/lib/owner.ts` → `projectName`). The cross-repo spec chose the name over the git remote
URL and accepted that a rename orphans old links (`.crank/cross-repo-memory/spec.md` criterion 13).
In the default `exclude` git mode, `config.json` is not shared, so two users' checkouts of one repo
get different names whenever their folders differ. A store that several users, or a hosted
service, merge needs a key that holds across layouts and renames.

## Decision

A project's id is the SHA of its git root commit. The CLI computes it at init and upgrade and
caches it in `.crank/config.json`. A `config.json` `id` overrides it, for forks or monorepo splits
that want separate memory. A project nested below its repo's top appends its repo-relative
directory (`3f9a…:packages/api`), so nested installs in one monorepo stay distinct. A project
outside git gets a UUID that init generates, marked local-only. When a repo has several root
commits, the id is the root at the end of HEAD's first-parent chain (`git rev-list --max-parents=0
--first-parent HEAD`), so merging another history in later never changes it; once cached in
`config.json` it is never recomputed. The name stays a display alias.
Every anchor that crosses projects stores the id, and the registry maps an id to its roots.

## Considered options

- **Config name** (the old choice): it changes with folder names and renames, and orphans links.
- **Normalized remote URL**: rejected because it differs between forks and hosts, changes when a
  host moves, and doesn't exist for local-only repos.
- **All roots, or the oldest one**: rejected because a later merge of another history changes the
  set.
- **UUID generated at init**: shared only in commit mode, and two independent inits of one repo get
  different ids.

## Consequences

- Forks share an id unless they set an override.
- A repo with no commits gets an id only after its first commit.
- A shallow clone gets no id until it is unshallowed (`git fetch --unshallow`): its root-commit lookup returns the shallow boundary, not the true root, and a cached id is never recomputed.
- Moving a nested project to another directory changes its id unless it sets an override.
- A history rewrite that replaces the root commit (`git filter-repo`) changes a freshly computed
  id; a cached `config.json` id or an override keeps the old one.
