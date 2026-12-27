# ADR 0009 — The Effective Access console stays as published

## Status

Accepted (2026-12-27)

## Context

`reports/effective-access/console/` is a deterministic standalone page with
its own generator and check mode. The core report (`watchdog-report/v1`,
`packages/core/src/report`) is now the format for new reports from
`investigate`, the CLI and the extension. Re-rendering the console on the
core report would give one format, but the console page is the artifact
readers are evaluating in the current presentation-validation round, and
any material change to it starts a new validation revision.

## Decision

- The console page and its generator stay as they are. Its check mode keeps
  guarding byte-identical output. The README keeps linking it.
- New reports (doctor, inspect, investigate, the demo) use the core report.
  No new bespoke HTML generators.
- After the presentation round closes, the same evidence may be rendered
  as a core report next to the console, with a content-equivalence check
  (same cells, findings and digests). It would supplement the console,
  never replace it.

## Consequences

- One historical page keeps its own renderer. That cost is bounded: it is
  frozen and covered by its check mode.
- Product surfaces converge on one report format without disturbing a
  published evidence page.
