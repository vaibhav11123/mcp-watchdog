# ADR 0001 — Evidence-first health

## Status

Accepted (2026-12-06)

## Context

Heuristic “green after connect” and inventing discovery/execution success from empty status produced false-healthy rows and over-confident Doctor causes (e.g. bare retry → `spawn.closed`).

## Decision

Ship a typed `Evidence<T>` model with generation freshness, six named invariants, diagnosis abstention, and recovery postconditions. Document in `WALKTHROUGH.md` / `docs/engineering/EVIDENCE.md`. Gate docs + Mermaid via `verify-walkthrough` on aggregate CI.

## Consequences

- Connect alone never yields `healthy`.
- UI/CLI may show more `unknown` / abstain — intentional honesty.
- FailureBench scores false-healthy rate independently of Watchdog’s own labels.
