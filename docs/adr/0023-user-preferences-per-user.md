# 0023 — User preferences belong to the user, not the project

Date: 2026-11-29. Status: accepted.

## Context

Preferences live under `### User Preferences` in each project's `.crank/cerebrum.md`, with no
author. Most of them describe one person's way of working, so each project keeps its own copy,
and in commit mode one person's style reaches every teammate.

## Decision

A user preference lives in `<crank home>/preferences.md`. It is injected at every session start
ahead of the project cerebrum, within the preferences token cap, and consolidation maintains it
with its own archive. Project conventions stay in the project's cerebrum. The digest tags each
proposal's scope, and consolidation may reclassify it before accepting it.

## Considered options

- **One per-project list with an author**: rejected because one person's style copied into each
  project drifts, and in commit mode it would be imposed on teammates.

## Consequences

- A preference that really is one user's choice for one project has no home until a
  user-in-project scope exists.
- Existing `### User Preferences` bullets stay as project conventions until consolidation or an
  audit moves a personal one.
