# EXP-CAT-04 exploratory runs

Runs taken while the CAT-04 harness was being built, before the prewarm gate was committed (`e6387c9`). The headline MCP-004 evidence is the set of clean-SHA runs one directory up. These are kept for the natural-mode failure rate and for the diagnosis in `reproductions/MCP-004/README.md`.

| File                                                 | Harness                               | Mode                                     | Primary seeds                          |
| ---------------------------------------------------- | ------------------------------------- | ---------------------------------------- | -------------------------------------- |
| `0.174.0-flag-off-run1-13e18b7.json`                 | `13e18b7`                             | flag off                                 | INCONCLUSIVE 3/3 (host never re-lists) |
| `0.174.0-flag-on-run2-a959312.json`                  | `a959312`                             | natural prewarm                          | PASS 2, FAIL 1                         |
| `0.174.0-flag-on-2026-12-06T04-50-46-040Z.json`      | `1735900`                             | natural prewarm                          | PASS 9, FAIL 1                         |
| `0.174.0-flag-on-2026-12-06T04-53-56-088Z.json`      | `1735900` + uncommitted stderr option | natural prewarm, `RUST_LOG=debug`        | FAIL 1                                 |
| `0.174.0-flag-on-2026-12-06T04-56-39-614Z.json`      | `1735900` + uncommitted stderr option | natural prewarm, `RUST_LOG=debug`        | PASS 5                                 |
| `0.174.0-flag-on-2026-12-06T04-58-59-823Z.json`      | `1735900` + uncommitted stderr option | natural prewarm, `RUST_LOG=debug`        | PASS 8, FAIL 2                         |
| `0.174.0-flag-on-2026-12-06T05-{13,16,18,20}-*.json` | `1735900` + uncommitted prewarm gate  | natural prewarm                          | PASS 10, FAIL 2 (four 3-seed runs)     |
| `0.174.0-flag-on-prewarm-*-2026-12-06T05-*.json`     | `1735900` + uncommitted prewarm gate  | gated arms (same shapes as the headline) | same outcomes as the headline runs     |

Natural-mode total across these files: 41 primary seeds, 7 FAIL, 34 PASS, 0 INCONCLUSIVE. Every natural-mode FAIL replay passed (graded `flaky`), which is expected: the trigger depends on when an unauthenticated prewarm connect fails.

One earlier natural-mode 3-seed run (0 FAIL) is not here: its output file was overwritten by the next run, before commit `1735900` added per-run timestamps to output names.

The `prewarmFailedDuringList2` field in `0.174.0-flag-on-prewarm-fail_after_converge-*.json` seed 5 was recomputed at publish time (`true` → `false`): the first harness bound was inclusive at the list#2 return and used harness ack times. The committed bound uses the fixture's own list#2 start and return events, exclusive at return. Each changed seed carries a note.
